import { describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { TICK_READS_PER_PASS, TickCalls } from "../../../src/tick/calls.ts";
import type { SlotCtx } from "../../../src/tick/finish.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { alarmArgv } from "../../helpers/alarm-messages.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { passReadyCards } from "../../helpers/ready-pass.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { GROOMED } from "../../helpers/tl-wake-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const STATES = [
  { id: "s-back", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-canceled", name: "Canceled", type: "canceled" },
];
const sha = (t: string) => createHash("sha256").update(t).digest("hex");

async function load() {
  const mod = await import("../../../src/tick/tl-wake.ts").catch(() => null);
  expect(mod?.wakeReadyLow).toBeDefined();
  if (mod === null) throw new Error("tl-wake is missing");
  return mod;
}

function world(floor?: number) {
  const dir = tempDir();
  mkdirSync(dir, { recursive: true });
  const config: Config = {
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { p: { repo: "/r", connection: "c" }, q: { repo: "/q", connection: "c" } },
    machines: {
      hq: { slots: 4 },
      w1: { slots: 6, ssh: { host: "w1", user: "u", key: "/k" }, repos: { p: ["/r"] } },
    },
    ...(floor === undefined ? {} : { tick: { ready_floor: floor } }),
  };
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const session = (name: string, role: "tl" | "engineer", project: string, card: string | null) =>
    store.insertSession({
      session_id: `id-${name}`,
      name,
      role,
      card_id: card,
      project,
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "running",
      started_at: 1,
    });
  session("tl:p", "tl", "p", null);
  session("tl:q", "tl", "q", null);
  session("eng:A-9", "engineer", "p", "A-9");
  const fake = new FakeTracker(STATES);
  passReadyCards(store, fake, "Todo");
  const { factory } = fakeFactory({ c: fake });
  const told = alarmArgv(store, "ready-low");
  const ctx: SlotCtx = {
    config,
    env: { HOME: dir, K: "key" },
    tracker: factory,
    store,
    life: { clock },
    unlocked: <T>(body: () => Promise<T>) => body(),
    lockLost: null,
    seams: { spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
    failed: false,
    tally: newTally(),
    tell: async () => ({ exitCode: 1, stdout: "", stderr: "no tell" }),
  };
  const fail = (card: string, text: string) => {
    store.addSpecReview({
      card_id: card,
      round: store.specReviewsForCard(card).length + 1,
      verdict: "FAIL",
      reply: "",
      draft_sha256: sha(text),
      draft: null,
    });
    seedSpecState(store, card, "FAIL", text, fake.cards.get(card)?.title);
  };
  return { ctx, store, fake, told, clock, fail };
}

/** A second connection to the world's store that never waits for the write lock. */
function peerOf(env: { HOME?: string }, clock: FakeClock): Store {
  const peer = Store.open(join(env.HOME ?? "", "devd.db"), clock, { busyTimeoutMs: 0 });
  if (!peer.ok) throw new Error(peer.error.kind);
  return peer.value;
}

/** Parks the card through the peer: "parked", or "busy" when another connection holds the lock. */
function peerPark(peer: Store, card: string): string {
  try {
    peer.appendEvent("card.parked", { card, project: "p", reason: "wait", by: "tl", until: null });
    return "parked";
  } catch (e) {
    return /locked|busy/i.test(String(e)) ? "busy" : String(e);
  }
}

describe("wakeReadyLow", () => {
  test("a backlog larger than the read allowance still notifies the TL with verified candidates", async () => {
    const { wakeReadyLow } = await load();
    const w = world();
    for (let n = 1; n <= TICK_READS_PER_PASS + 2; n++)
      w.fake.put(`A-${n}`, "Backlog", "candidate", GROOMED, { rank: n });
    const calls = new TickCalls(w.clock);
    // The batch is capped at the shortfall: raise floor and slots so the read allowance binds.
    const config = {
      ...w.ctx.config,
      tick: { ready_floor: 40 },
      machines: {
        w1: { slots: 40, ssh: { host: "w1", user: "u", key: "/k" }, repos: { p: ["/r"] } },
      },
    };
    const ctx = { ...w.ctx, config, calls, tracker: calls.tracker(w.ctx.tracker) };
    await wakeReadyLow(ctx, "p");
    expect(w.told).toHaveLength(1);
    expect(w.told[0]?.[2]).toContain("Groom in this order: A-1,");
    const read = w.fake.calls.filter((c) => c.op === "card");
    expect(read).toHaveLength(TICK_READS_PER_PASS);
    expect(calls.deferred).toHaveLength(1);
    expect(w.told[0]?.[2]).not.toContain(calls.deferred[0] ?? "missing deferral");
    for (const call of read) if (call.op === "card") expect(w.told[0]?.[2]).toContain(call.id);
  });

  test("unexpected card errors are not treated as quota deferrals", async () => {
    const { wakeReadyLow } = await load();
    const w = world();
    w.fake.put("A-1", "Backlog", undefined, GROOMED);
    w.fake.card = async () => {
      throw new Error("unexpected card error");
    };
    await expect(wakeReadyLow(w.ctx, "p")).rejects.toThrow("unexpected card error");
    expect(w.told).toHaveLength(0);
  });

  test("config: ready_floor is a whole number of 0 or more", () => {
    const parse = (v: unknown) => Config.safeParse({ tick: { ready_floor: v } });
    expect(parse(5).success).toBe(true);
    expect(parse(0).success).toBe(true);
    for (const bad of [-1, 2.5, "5"]) {
      const r = parse(bad);
      expect(r.success).toBe(false);
      if (!r.success) expect(JSON.stringify(r.error.issues)).toContain("ready_floor");
    }
  });

  test("one Engineer, one Ready card, floor 5, eligible backlog: first pass tells own TL as many eligible cards as the shortfall", async () => {
    const { wakeReadyLow } = await load();
    const w = world();
    w.fake.put("A-1", "Todo");
    for (const id of ["A-2", "A-3", "A-4", "A-5", "A-6", "A-7"])
      w.fake.put(id, "Backlog", undefined, GROOMED);
    await wakeReadyLow(w.ctx, "p");
    expect(w.told).toEqual([
      [
        "tell",
        "tl:p",
        'devd tick: ready-low: 1 ready, floor 5. Groom in this order: A-2, A-3, A-4, A-5. Park each one that must wait, with the reason, so the tick stops naming it: devd card park <card> --reason "<why>".',
      ],
    ]);
  });

  test("empty ready list with eligible backlog sends; an empty backlog does not", async () => {
    const { wakeReadyLow } = await load();
    const w = world();
    await wakeReadyLow(w.ctx, "p");
    expect(w.told).toEqual([]);
    w.fake.put("A-2", "Backlog", undefined, GROOMED);
    await wakeReadyLow(w.ctx, "p");
    expect(w.told.map((t) => t[1])).toEqual(["tl:p"]);
    expect(w.told[0]?.[2]).toContain("0 ready, floor 5");
  });

  test("floor 0 and a full ready list send nothing", async () => {
    const { wakeReadyLow } = await load();
    const off = world(0);
    off.fake.put("A-2", "Backlog", undefined, GROOMED);
    await wakeReadyLow(off.ctx, "p");
    const full = world(1);
    full.fake.put("A-1", "Todo");
    full.fake.put("A-2", "Backlog", undefined, GROOMED);
    await wakeReadyLow(full.ctx, "p");
    expect(off.told.concat(full.told)).toEqual([]);
  });

  test("a card with a Hold heading or an open blocker is not named", async () => {
    const { wakeReadyLow } = await load();
    const w = world();
    w.fake.put("A-2", "Backlog", "held", "text\n\n## Hold\nwait");
    w.fake.put("A-3", "Backlog", "blocked", GROOMED, {
      blockedBy: [{ id: LinearId.parse("A-8"), done: false }],
    });
    w.fake.put("A-4", "Backlog", "free", GROOMED, {
      blockedBy: [{ id: LinearId.parse("A-7"), done: true }],
    });
    await wakeReadyLow(w.ctx, "p");
    expect(w.told[0]?.[2]).toContain("Groom in this order: A-4.");
  });

  test("repeats only when the count dropped, never for an unchanged batch", async () => {
    const { wakeReadyLow } = await load();
    const w = world();
    w.fake.put("A-1", "Todo");
    w.fake.put("A-2", "Backlog", undefined, GROOMED);
    await wakeReadyLow(w.ctx, "p");
    w.clock.advance(29 * MIN);
    await wakeReadyLow(w.ctx, "p");
    expect(w.told).toHaveLength(1);
    // A card named in the last 24 hours is not named again, so the drop names a new card.
    w.fake.put("A-3", "Backlog", undefined, GROOMED);
    w.fake.put("A-1", "Done");
    await wakeReadyLow(w.ctx, "p");
    expect(w.told).toHaveLength(2);
    expect(w.told[1]?.[2]).toContain("Groom in this order: A-3. Park");
    w.clock.advance(29 * MIN);
    await wakeReadyLow(w.ctx, "p");
    expect(w.told).toHaveLength(2);
    w.clock.advance(2 * MIN);
    await wakeReadyLow(w.ctx, "p");
    // The same batch for the same count is never sent twice, whatever its age.
    expect(w.told).toHaveLength(2);
  });

  describe("a ready card taken after the last message", () => {
    /** Ready 0, one groomable card, and one sent message at T. */
    async function sentAtT() {
      const { wakeReadyLow } = await load();
      const w = world();
      w.fake.put("A-2", "Backlog", undefined, GROOMED);
      await wakeReadyLow(w.ctx, "p");
      expect(w.told).toHaveLength(1);
      let n = 0;
      const engineer = (card: string, project: string, startedAt: number) =>
        w.store.insertSession({
          session_id: `eng-${++n}`,
          name: `eng:${card}:${n}`,
          role: "engineer",
          card_id: card,
          project,
          machine: "hq",
          runtime: "claude",
          handle: "h",
          cwd: "/r",
          status: "gone",
          started_at: startedAt,
        });
      const pass = async (minutesAfterT: number) => {
        w.clock.advance(NOW + minutesAfterT * MIN - w.clock.now());
        await wakeReadyLow(w.ctx, "p");
        return w.told.length - 1;
      };
      return { w, engineer, pass };
    }

    test("a first Engineer session of a card that leaves the count unchanged sends nothing", async () => {
      const { w, engineer, pass } = await sentAtT();
      engineer("A-3", "p", NOW + MIN);
      // The state is the ready count: a new candidate does not make a new message.
      w.fake.put("A-4", "Backlog", undefined, GROOMED);
      expect(await pass(2)).toBe(0);
      expect(await pass(3)).toBe(0);
    });

    test("a second session of a card that ran before the message keeps the hold", async () => {
      const { engineer, pass } = await sentAtT();
      engineer("A-9", "p", NOW + MIN);
      expect(await pass(2)).toBe(0);
      expect(await pass(29)).toBe(0);
      expect(await pass(30)).toBe(0);
    });

    test("no start, a start in another project, or a start before the message keeps the hold", async () => {
      const starts: ([string, string, number] | null)[] = [
        null,
        ["A-3", "q", NOW + MIN],
        ["A-3", "p", NOW - MIN],
      ];
      for (const start of starts) {
        const { engineer, pass } = await sentAtT();
        if (start !== null) engineer(start[0], start[1], start[2]);
        expect(await pass(2)).toBe(0);
        expect(await pass(29)).toBe(0);
        expect(await pass(30)).toBe(0);
      }
    });

    test("a ready list at the floor sends nothing after a first Engineer session", async () => {
      const { wakeReadyLow } = await load();
      const w = world(1);
      w.fake.put("A-2", "Backlog", undefined, GROOMED);
      await wakeReadyLow(w.ctx, "p");
      expect(w.told).toHaveLength(1);
      w.fake.put("A-1", "Todo");
      w.store.insertSession({
        session_id: "eng-new",
        name: "eng:A-3",
        role: "engineer",
        card_id: "A-3",
        project: "p",
        machine: "hq",
        runtime: "claude",
        handle: "h",
        cwd: "/r",
        status: "running",
        started_at: NOW + MIN,
      });
      w.clock.advance(2 * MIN);
      await wakeReadyLow(w.ctx, "p");
      expect(w.told).toHaveLength(1);
    });
  });

  test("two concurrent calls send one message", async () => {
    const { wakeReadyLow } = await load();
    const w = world();
    w.fake.put("A-2", "Backlog", undefined, GROOMED);
    await Promise.all([wakeReadyLow(w.ctx, "p"), wakeReadyLow(w.ctx, "p")]);
    expect(w.told).toHaveLength(1);
  });

  test("a failed spec review of unchanged text is not named; changed text is", async () => {
    const { wakeReadyLow } = await load();
    const w = world();
    w.fake.put("A-2", "Backlog", "two", "old text");
    w.fail("A-2", "old text");
    await wakeReadyLow(w.ctx, "p");
    expect(w.told).toEqual([]);
    w.fake.put("A-2", "Backlog", "two", "new text");
    await wakeReadyLow(w.ctx, "p");
    expect(w.told[0]?.[2]).toContain("A-2");
  });
});

describe("role text", () => {
  test("tl-reference.md has the ready-low line", () => {
    const text = readFileSync(join(import.meta.dir, "../../../roles/tl-reference.md"), "utf8");
    const lines = text.split("\n").filter((l) => l.includes("ready-low"));
    expect(lines).toHaveLength(1);
    const line = lines[0] ?? "";
    for (const part of [
      "spec-review the named cards in print order",
      "move each PASS card to ready",
      "leave a FAIL card in the backlog",
      "tell the owner once",
      "whether or not a slot is free",
    ])
      expect(line).toContain(part);
  });

  test("a park set during the tracker reads keeps the card out of the ready-low text", async () => {
    const { wakeReadyLow } = await load();
    const { recordPark } = await import("../../../src/tick/park.ts");
    const w = world();
    for (const id of ["A-2", "A-3"]) w.fake.put(id, "Backlog", undefined, GROOMED);
    const read = w.fake.card.bind(w.fake);
    w.fake.card = async (id) => {
      const res = await read(id);
      if (id === "A-3")
        recordPark(w.store, { card: "A-2", project: "p", reason: "wait", by: "tl", until: null });
      return res;
    };
    await wakeReadyLow(w.ctx, "p");
    expect(w.told).toHaveLength(1);
    expect(w.told[0]?.[2]).toContain("Groom in this order: A-3. Park");
  });

  test("another process cannot park a card between the ready-low check and its record", async () => {
    const { wakeReadyLow } = await load();
    const w = world();
    w.fake.put("A-2", "Backlog", undefined, GROOMED);
    const other = peerOf(w.ctx.env, w.clock);
    const append = w.store.appendEvent.bind(w.store);
    const peer: string[] = [];
    spyOn(w.store, "appendEvent").mockImplementation((kind, data) => {
      if (kind === "tick.act" && JSON.stringify(data).includes(`"key":"readylow:p"`))
        peer.push(peerPark(other, "A-2"));
      return append(kind, data);
    });
    await wakeReadyLow(w.ctx, "p");
    other.close();
    expect(peer).toEqual(["busy"]);
    expect(w.told).toHaveLength(1);
  });
});
