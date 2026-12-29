import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import type { SlotCtx } from "../../../src/tick/finish.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { passReadyCards } from "../../helpers/ready-pass.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { GROOMED } from "../../helpers/tl-wake-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

async function load() {
  const mod = await import("../../../src/tick/tl-wake.ts").catch(() => null);
  expect(mod?.wakeIdleTl).toBeDefined();
  if (mod === null) throw new Error("tl-wake is missing");
  return mod;
}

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
const IDLE: readonly Record<string, unknown>[] = [];

/** Adds a TL session row `tl:<project>` idle for `idleS` seconds (null: it works). */
function seedTl(store: Store, project: string, idleS: number | null, id = `tl-${project}`) {
  store.insertSession({
    session_id: id,
    name: `tl:${project}`,
    role: "tl",
    card_id: null,
    project,
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/r",
    status: "running",
    started_at: 1,
  });
  if (idleS !== null) store.setIdleSince(id, NOW - idleS * 1000);
}

const M1 = { projectId: "pr", milestone: "M1", milestoneOrder: 1 };
const M2 = { projectId: "pr", milestone: "M2", milestoneOrder: 2 };
const GROOM = (card: string) =>
  `devd tick: worker w1 has a free slot and ${card} needs grooming: it has no passed spec review. Groom it, or park it with the reason so the tick stops naming it: devd card park ${card} --reason "<why>".`;

function world(slots = 1) {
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
    projects: { p: { repo: "/r", connection: "c" } },
    machines: {
      hq: { slots: 4 },
      w1: { slots, ssh: { host: "w1", user: "u", key: "/k" }, repos: { p: ["/w1/p"] } },
    },
  };
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  seedTl(store, "p", 120);
  const fake = new FakeTracker(STATES);
  passReadyCards(store, fake, "Todo");
  const { factory } = fakeFactory({ c: fake });
  const told: string[][] = [];
  const mode: { fail: boolean; hold: Promise<void> | null; entered: () => void } = {
    fail: false,
    hold: null,
    entered: () => {},
  };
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
    tell: async (argv: readonly string[]) => {
      const hold = mode.hold;
      mode.hold = null;
      if (hold !== null) {
        mode.entered();
        await hold;
        return { exitCode: 1, stdout: "", stderr: "late failure" };
      }
      if (mode.fail) return { exitCode: 1, stdout: "", stderr: "queue full" };
      told.push([...argv]);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };
  const review = (card: string, round: number, verdict: "PASS" | "FAIL") => {
    store.addSpecReview({
      card_id: card,
      round,
      verdict,
      reply: "",
      draft_sha256: "x",
      draft: null,
    });
    seedSpecState(store, card, verdict);
  };
  const stop = (card: string, id: string, at: number) => {
    store.insertSession({
      session_id: id,
      name: `eng:${card}`,
      role: "engineer",
      card_id: card,
      project: "p",
      machine: "w1",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "gone",
      started_at: at,
    });
    store.appendEvent("session.exit", { session: id, at: NOW + at });
  };
  const texts = () => told.map((t) => t[2]);
  return { ctx, store, fake, told, mode, clock, review, stop, texts };
}

describe("wakeIdleTl for a Backlog card", () => {
  test("names a current-milestone Backlog card with no review or a non-PASS latest review", async () => {
    const { wakeIdleTl } = await load();
    const none = world();
    none.fake.put("A-1", "Backlog", "one", GROOMED, M1);
    await wakeIdleTl(none.ctx, "p", IDLE);
    expect(none.texts()).toEqual([GROOM("A-1")]);
    expect(none.told[0]?.slice(0, 2)).toEqual(["tell", "tl:p"]);

    const failed = world();
    failed.fake.put("A-1", "Backlog", "one", GROOMED, M1);
    failed.review("A-1", 1, "FAIL");
    await wakeIdleTl(failed.ctx, "p", IDLE);
    expect(failed.texts()).toEqual([GROOM("A-1")]);

    const regress = world();
    regress.fake.put("A-1", "Backlog", "one", GROOMED, M1);
    regress.review("A-1", 1, "PASS");
    regress.review("A-1", 2, "FAIL");
    await wakeIdleTl(regress.ctx, "p", IDLE);
    expect(regress.texts()).toEqual([GROOM("A-1")]);
  });

  test("a passed card gets no wake; another milestone or none does", async () => {
    const { wakeIdleTl } = await load();
    const w = world();
    w.fake.put("A-1", "Backlog", "passed", GROOMED, M1);
    w.review("A-1", 1, "FAIL");
    w.review("A-1", 2, "PASS");
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(w.told).toEqual([]);
    const other = world();
    other.fake.put("A-1", "Backlog", "current", GROOMED, M1);
    other.review("A-1", 1, "PASS");
    other.fake.put("A-2", "Backlog", "later", GROOMED, M2);
    await wakeIdleTl(other.ctx, "p", IDLE);
    expect(other.texts()).toEqual([GROOM("A-2")]);
    const bare = world();
    bare.fake.put("A-3", "Backlog", "none");
    await wakeIdleTl(bare.ctx, "p", IDLE);
    expect(bare.texts()).toEqual([GROOM("A-3")]);
    const empty = world();
    await wakeIdleTl(empty.ctx, "p", IDLE);
    expect(empty.told).toEqual([]);
  });

  test("at most tick.groom_wakes_per_hour Backlog wakes in 60 minutes; other wakes do not count", async () => {
    const { wakeIdleTl } = await load();
    const w = world();
    for (const id of ["A-1", "A-2", "A-3"]) w.fake.put(id, "Backlog", id, GROOMED, M1);
    await wakeIdleTl(w.ctx, "p", IDLE);
    w.clock.advance(10 * MIN);
    await wakeIdleTl(w.ctx, "p", IDLE);
    w.review("A-1", 1, "PASS");
    w.review("A-2", 1, "PASS");
    w.clock.advance(10 * MIN);
    await wakeIdleTl(w.ctx, "p", IDLE);
    // A-1 was named before and still has no review, so it is the top draft.
    const first =
      " Review A-1 first: it is the top draft without a spec review (devd review spec).";
    expect(w.texts()).toEqual([GROOM("A-1"), `${GROOM("A-2")}${first}`]);
    w.clock.advance(41 * MIN);
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(w.texts()).toEqual([GROOM("A-1"), `${GROOM("A-2")}${first}`, GROOM("A-3")]);

    const r = world();
    for (const id of ["A-1", "A-2", "A-3"]) r.fake.put(id, "Backlog", id, GROOMED, M1);
    r.fake.put("A-4", "Todo");
    r.fake.put("A-5", "In Progress");
    r.stop("A-5", "s5", 1000);
    await wakeIdleTl(r.ctx, "p", IDLE);
    r.fake.put("A-5", "Done");
    r.clock.advance(MIN);
    await wakeIdleTl(r.ctx, "p", IDLE);
    r.fake.put("A-4", "Done");
    expect(r.texts()[0]).toContain("A-5 stopped");
    expect(r.texts()[1]).toContain("A-4 is ready");
    for (const id of ["A-1", "A-2"]) {
      r.clock.advance(MIN);
      await wakeIdleTl(r.ctx, "p", IDLE);
      r.review(id, 1, "PASS");
    }
    r.clock.advance(MIN);
    await wakeIdleTl(r.ctx, "p", IDLE);
    expect(r.texts().slice(2)).toEqual([GROOM("A-1"), GROOM("A-2")]);
  });

  test("the same card woken again counts again toward the limit", async () => {
    const { wakeIdleTl } = await load();
    const w = world();
    w.fake.put("A-1", "Backlog", "one", GROOMED, M1);
    await wakeIdleTl(w.ctx, "p", IDLE);
    w.clock.advance(16 * MIN);
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(w.texts()).toEqual([GROOM("A-1"), GROOM("A-1")]);
    w.fake.put("A-2", "Backlog", "two", GROOMED, M1);
    w.review("A-1", 1, "PASS");
    w.clock.advance(16 * MIN);
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(w.told).toHaveLength(2);
  });

  test("a failed ready wake does not remove an earlier Backlog wake from the count", async () => {
    const { wakeIdleTl } = await load();
    const w = world();
    w.fake.put("A-1", "Backlog", "one", GROOMED, M1);
    w.fake.put("A-2", "Backlog", "two", GROOMED, M1);
    w.fake.put("A-3", "Backlog", "three", GROOMED, M1);
    await wakeIdleTl(w.ctx, "p", IDLE);
    w.fake.put("A-1", "Todo");
    w.clock.advance(16 * MIN);
    w.mode.fail = true;
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(w.told).toHaveLength(1);
    w.mode.fail = false;
    w.fake.put("A-1", "Done");
    w.clock.advance(MIN);
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(w.texts()).toEqual([GROOM("A-1"), GROOM("A-2")]);
    w.clock.advance(MIN);
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(w.told).toHaveLength(2);
  });

  test("a tell that fails late removes its own wake, not a later Backlog wake", async () => {
    const { wakeIdleTl } = await load();
    const w = world();
    w.ctx.config.tick = { groom_wakes_per_hour: 1 };
    w.fake.put("A-1", "Todo", "one", "", M1);
    let release = () => {};
    w.mode.hold = new Promise<void>((r) => {
      release = r;
    });
    const entered = new Promise<boolean>((r, reject) => {
      w.mode.entered = () => r(true);
      AbortSignal.timeout(2000).addEventListener("abort", () => reject(new Error("tell not held")));
    });
    const first = wakeIdleTl(w.ctx, "p", IDLE);
    try {
      expect(await entered).toBe(true);
      w.fake.put("A-1", "Backlog", "one", GROOMED, M1);
      // The card went back to the Backlog: its newer review is not a PASS.
      w.review("A-1", 2, "FAIL");
      w.clock.advance(16 * MIN);
      await wakeIdleTl(w.ctx, "p", IDLE);
      expect(w.texts()).toEqual([GROOM("A-1")]);
    } finally {
      release();
      await first;
    }
    w.fake.put("A-2", "Backlog", "two", GROOMED, M1);
    w.fake.put("A-1", "Done");
    w.clock.advance(MIN);
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(w.told).toHaveLength(1);
  }, 5000);

  test("a limit of 0 turns the Backlog wake off", async () => {
    const { wakeIdleTl } = await load();
    const w = world();
    w.ctx.config.tick = { groom_wakes_per_hour: 0 };
    w.fake.put("A-1", "Backlog", "one", GROOMED, M1);
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(w.told).toEqual([]);
  });

  test("the order is stopped In Review, stopped In Progress, ready, then Backlog", async () => {
    const { wakeIdleTl } = await load();
    const w = world();
    w.fake.put("A-1", "In Progress");
    w.fake.put("A-2", "In Review");
    w.fake.put("A-3", "Todo");
    w.fake.put("A-4", "Backlog", "groom", GROOMED, M1);
    w.stop("A-1", "s1", 1000);
    w.stop("A-2", "s2", 2000);
    const named = async () => {
      w.clock.advance(16 * MIN);
      await wakeIdleTl(w.ctx, "p", IDLE);
      return w.texts().at(-1) ?? "";
    };
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(w.texts().at(-1)).toContain("A-2 stopped");
    w.fake.put("A-2", "Done");
    expect(await named()).toContain("A-1 stopped");
    w.fake.put("A-1", "Done");
    expect(await named()).toContain("A-3 is ready");
    w.fake.put("A-3", "Done");
    expect(await named()).toBe(GROOM("A-4"));
  });

  test("a ready card is named and the Backlog card is not", async () => {
    const { wakeIdleTl } = await load();
    const w = world();
    w.fake.put("A-1", "Todo");
    w.fake.put("A-2", "Backlog", "groom", GROOMED, M1);
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(w.texts()).toHaveLength(1);
    expect(w.texts()[0]).toContain("A-1 is ready");
  });

  test("the suppression window, a failed tell, no free slot and a busy TL", async () => {
    const { wakeIdleTl } = await load();
    const w = world();
    w.fake.put("A-1", "Backlog", "one", GROOMED, M1);
    await wakeIdleTl(w.ctx, "p", IDLE);
    w.clock.advance(14 * MIN);
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(w.told).toHaveLength(1);
    w.clock.advance(2 * MIN);
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(w.told).toHaveLength(2);

    const f = world();
    f.fake.put("A-1", "Backlog", "one", GROOMED, M1);
    f.mode.fail = true;
    await wakeIdleTl(f.ctx, "p", IDLE);
    expect(f.told).toEqual([]);
    f.mode.fail = false;
    await wakeIdleTl(f.ctx, "p", IDLE);
    expect(f.texts()).toEqual([GROOM("A-1")]);

    const full = world(0);
    full.fake.put("A-1", "Backlog", "one", GROOMED, M1);
    await wakeIdleTl(full.ctx, "p", IDLE);
    const busy = world();
    busy.fake.put("A-1", "Backlog", "one", GROOMED, M1);
    busy.store.setIdleSince("tl-p", NOW - 59_000);
    await wakeIdleTl(busy.ctx, "p", IDLE);
    expect(full.told).toEqual([]);
    expect(busy.told).toEqual([]);
  });
});

async function load2() {
  const mod = await import("../../../src/tick/tl-wake.ts").catch(() => null);
  expect(mod?.candidates).toBeDefined();
  if (mod === null) throw new Error("tl-wake is missing");
  return mod;
}

describe("candidates caps groom picks by the ready list", () => {
  async function grooms(ready: number, backlog: [string, object?][]) {
    const mod = await import("../../../src/tick/tl-wake.ts").catch(() => null);
    expect(mod?.candidates).toBeDefined();
    const w = world();
    for (let i = 0; i < ready; i++) w.fake.put(`R-${i}`, "Todo");
    for (const [i, [id, extra]] of backlog.entries())
      w.fake.put(id, "Backlog", id, GROOMED, { rank: i, ...extra });
    const { connectionOf } = await import("../../../src/tick/finish.ts");
    const open = connectionOf(w.ctx, "p");
    if (open === null || mod === null) throw new Error("no connection");
    const picks = await mod.candidates(w.ctx, open, ["w1"]);
    if (picks === null) throw new Error("tracker unreadable");
    return picks.filter((p) => p.groom === true).map((p) => p.card);
  }
  const five: [string, object?][] = ["B-1", "B-2", "B-3", "B-4", "B-5"].map((id) => [id, M1]);

  test("2 ready cards leave room for the first 2 Backlog cards", async () => {
    expect(await grooms(2, five)).toEqual(["B-1", "B-2"]);
  });

  test("4 ready cards leave no room", async () => {
    expect(await grooms(4, five)).toEqual([]);
    expect(await grooms(5, five)).toEqual([]);
  });

  test("0 ready cards allow 4 picks of 6", async () => {
    const six: [string, object?][] = [...five, ["B-6", M1]];
    expect(await grooms(0, six)).toHaveLength(4);
  });

  test("the cap keeps returned order across milestones with equal priority", async () => {
    const { selectGroomCards } = await load2();
    const cards = [
      { id: "B-7", milestone: "M6", milestoneOrder: 6, priority: 0, rank: 0 },
      { id: "B-8", milestone: "M5.5", milestoneOrder: 5.5, priority: 0, rank: 1 },
      { id: "B-9", milestone: "M5.5", milestoneOrder: 5.5, priority: 0, rank: 2 },
    ];
    expect(selectGroomCards(cards, 2, () => true).map((c) => c.id)).toEqual(["B-7", "B-8"]);
    expect(cards.map((c) => c.id)).toEqual(["B-7", "B-8", "B-9"]);
  });

  test("the cap does not reorder returned cards by priority", async () => {
    const { selectGroomCards } = await load2();
    const cards = [
      { id: "B-1", priority: 3 },
      { id: "B-2", priority: 1 },
      { id: "B-3", priority: 2 },
    ];
    expect(selectGroomCards(cards, 2, () => true).map((c) => c.id)).toEqual(["B-1", "B-2"]);
  });

  test("candidates caps the default listBacklog order across milestones", async () => {
    const M6 = { projectId: "pr", milestone: "M6", milestoneOrder: 6, priority: 0 };
    const M55 = { projectId: "pr", milestone: "M5.5", milestoneOrder: 5.5, priority: 0 };
    expect(
      await grooms(2, [
        ["B-7", M6],
        ["B-8", M55],
        ["B-9", M6],
      ]),
    ).toEqual(["B-8", "B-7"]);
  });

  test("a card with no milestone is picked", async () => {
    expect(await grooms(2, [["B-1"]])).toEqual(["B-1"]);
  });

  test("Done and canceled cards are not picked", async () => {
    const w = world();
    w.fake.put("D-1", "Done");
    w.fake.put("C-1", "Canceled");
    w.fake.put("B-1", "Backlog", undefined, GROOMED);
    const { connectionOf } = await import("../../../src/tick/finish.ts");
    const open = connectionOf(w.ctx, "p");
    if (open === null) throw new Error("no connection");
    const { candidates } = await load2();
    const picks = await candidates(w.ctx, open, ["w1"]);
    if (picks === null) throw new Error("tracker unreadable");
    expect(picks.filter((p) => p.groom === true).map((p) => p.card)).toEqual(["B-1"]);
  });
});
