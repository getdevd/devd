import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import type { SlotCtx } from "../../../src/tick/finish.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { passReadyCards } from "../../helpers/ready-pass.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const STATES = [
  { id: "s-back", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const M1 = { projectId: "pr", milestone: "M1", milestoneOrder: 1 };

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
  store.insertSession({
    session_id: "tl-p",
    name: "tl:p",
    role: "tl",
    card_id: null,
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/r",
    status: "running",
    started_at: 1,
  });
  store.setIdleSince("tl-p", NOW - 120_000);
  const fake = new FakeTracker(STATES);
  passReadyCards(store, fake, "Todo");
  const { factory } = fakeFactory({ c: fake });
  const told: string[][] = [];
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
      told.push([...argv]);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };
  const session = (
    id: string,
    card: string | null,
    machine: string,
    status: "gone" | "running",
    at: number,
  ) => {
    store.insertSession({
      session_id: id,
      name: card === null ? `eng:${id}` : `eng:${card}`,
      role: "engineer",
      card_id: card,
      project: "p",
      machine,
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status,
      started_at: at,
    });
    if (status === "gone") store.appendEvent("session.exit", { session: id, at: NOW + at });
  };
  return { ctx, fake, told, session, store, clock };
}

const min = (n: number) => n * 60_000;

let seeded = 0;
function named(w: ReturnType<typeof world>, card: string, ago: number) {
  w.store.appendEvent("tick.act", {
    key: `tlwake:p:${card}:w1`,
    attempt: `seed-${++seeded}`,
    card,
    session: null,
    action: "tlwake",
    at: NOW - ago,
  });
}

function twoHeld() {
  const w = world();
  for (const [i, c] of ["A-5", "A-6"].entries()) {
    w.fake.put(c, "In Progress", "held", "");
    w.session(`held-${i}`, c, "w1", "gone", 2 + i);
  }
  return w;
}

async function order(w: ReturnType<typeof world>) {
  const mod = await import("../../../src/tick/tl-wake.ts").catch(() => null);
  expect(mod?.candidates).toBeDefined();
  const { connectionOf } = await import("../../../src/tick/finish.ts");
  const open = connectionOf(w.ctx, "p");
  if (open === null || mod === null) throw new Error("no connection");
  const picks = await mod.candidates(w.ctx, open, ["w1"], "p");
  if (picks === null) throw new Error("tracker unreadable");
  return picks.map((p) => p.card);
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

describe("recently named stopped cards keep their state order", () => {
  test("two cards named in the last 60 minutes stay ahead of the groom pick", async () => {
    const w = twoHeld();
    w.fake.put("A-1", "Backlog", "one", "", M1);
    named(w, "A-5", min(20));
    named(w, "A-6", min(30));
    expect(await order(w)).toEqual(["A-6", "A-5", "A-1"]);
  });

  test("a parked card is never named; comparable unparked cards still are", async () => {
    const { recordPark } = await import("../../../src/tick/park.ts");
    const w = twoHeld();
    w.fake.put("A-2", "Todo", "ready", "");
    w.fake.put("A-3", "Todo", "ready too", "");
    for (const card of ["A-5", "A-2"])
      recordPark(w.store, { card, project: "p", reason: "run elsewhere", by: "em", until: null });
    expect(await order(w)).toEqual(["A-6", "A-3"]);
  });

  test("a stopped card is named before ready and groom picks", async () => {
    const { wakeIdleTl } = await import("../../../src/tick/tl-wake.ts");
    const w = twoHeld();
    w.fake.put("A-2", "Todo", "ready", "");
    w.fake.put("A-1", "Backlog", "one", "", M1);
    named(w, "A-6", min(61));
    named(w, "A-5", min(20));
    // The earlier wake of A-5 changes nothing in the order.
    expect(await order(w)).toEqual(["A-6", "A-5", "A-2", "A-1"]);
    await wakeIdleTl(w.ctx, "p", []);
    expect(w.told).toHaveLength(1);
    expect(w.told[0]?.[2]).toContain("A-6 stopped");
  });

  test("a wake of another project does not hold the card", async () => {
    const w = twoHeld();
    w.fake.put("A-1", "Backlog", "one", "", M1);
    w.store.appendEvent("tick.act", {
      key: "tlwake:other:A-5:w1",
      attempt: "o",
      card: "A-5",
      session: null,
      action: "tlwake",
      at: NOW - min(5),
    });
    expect(await order(w)).toEqual(["A-6", "A-5", "A-1"]);
  });

  test("a failed wake does not hold the card", async () => {
    const w = twoHeld();
    w.fake.put("A-1", "Backlog", "one", "", M1);
    w.store.appendEvent("tick.act", {
      key: "tlwake:p:A-5:w1",
      attempt: "f",
      card: "A-5",
      session: null,
      action: "tlwake",
      at: NOW - min(5),
    });
    w.store.appendEvent("tlwake.failed", { key: "tlwake:p:A-5:w1", attempt: "f" });
    expect(await order(w)).toEqual(["A-6", "A-5", "A-1"]);
  });

  test("suppression skips a stopped card but never moves it behind the groom pick", async () => {
    const { wakeIdleTl } = await import("../../../src/tick/tl-wake.ts");
    const w = twoHeld();
    w.fake.put("A-1", "Backlog", "one", "", M1);
    const pass = async () => {
      w.store.setIdleSince("tl-p", w.clock.now() - 120_000);
      await wakeIdleTl(w.ctx, "p", []);
    };
    w.ctx.config.tick = { groom_wakes_per_hour: 100 };
    const who = () => w.told.map((t) => t[2]);
    // A-5 and the Backlog card were woken lately, so the wake skips them and names A-6.
    named(w, "A-6", min(30));
    named(w, "A-5", min(10));
    named(w, "A-1", min(5));
    await pass();
    expect(who()).toHaveLength(1);
    expect(who()[0]).toContain("A-6 stopped");
    // Each later pass, 16 minutes apart, names a stopped card again: the groom pick stays last.
    for (let i = 0; i < 3; i++) {
      w.clock.advance(min(16));
      await pass();
    }
    for (const text of who().slice(1)) expect(text).toContain("A-6 stopped");
    expect(who()).toHaveLength(4);
  });

  test("a held card is named when no groom pick is open and its suppression ended", async () => {
    const { wakeIdleTl } = await import("../../../src/tick/tl-wake.ts");
    const w = twoHeld();
    named(w, "A-5", min(20));
    named(w, "A-6", min(10));
    await wakeIdleTl(w.ctx, "p", []);
    expect(w.told).toHaveLength(1);
    expect(w.told[0]?.[2]).toContain("A-5 stopped");
  });

  test("a park set during the tracker reads keeps the card out of the wake", async () => {
    const { wakeIdleTl } = await import("../../../src/tick/tl-wake.ts");
    const { recordPark } = await import("../../../src/tick/park.ts");
    const w = world();
    w.fake.put("A-1", "Backlog", "one", "", M1);
    // The milestone read comes after the park list of the candidate read.
    const read = w.fake.openMilestones.bind(w.fake);
    w.fake.openMilestones = async (id) => {
      const res = await read(id);
      recordPark(w.store, { card: "A-1", project: "p", reason: "wait", by: "tl", until: null });
      return res;
    };
    await wakeIdleTl(w.ctx, "p", []);
    expect(w.told).toEqual([]);
  });

  test("another process cannot park the card between the wake check and its record", async () => {
    const { wakeIdleTl } = await import("../../../src/tick/tl-wake.ts");
    const w = world();
    w.fake.put("A-1", "Backlog", "one", "", M1);
    const other = peerOf(w.ctx.env, w.clock);
    const append = w.store.appendEvent.bind(w.store);
    const peer: string[] = [];
    spyOn(w.store, "appendEvent").mockImplementation((kind, data) => {
      if (kind === "tick.act") peer.push(peerPark(other, "A-1"));
      return append(kind, data);
    });
    await wakeIdleTl(w.ctx, "p", []);
    other.close();
    expect(peer).toEqual(["busy"]);
    expect(w.told).toHaveLength(1);
  });
});
