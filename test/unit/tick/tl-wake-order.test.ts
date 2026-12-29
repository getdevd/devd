import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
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
  const spawned: string[][] = [];
  const ctx: SlotCtx = {
    config,
    env: { HOME: dir, K: "key" },
    tracker: factory,
    store,
    life: { clock },
    unlocked: <T>(body: () => Promise<T>) => body(),
    lockLost: null,
    seams: {
      spawn: async (argv: readonly string[]) => {
        spawned.push([...argv]);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    },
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
  return { ctx, fake, told, spawned, session, store, clock };
}

async function cands(w: ReturnType<typeof world>) {
  const mod = await import("../../../src/tick/tl-wake.ts").catch(() => null);
  expect(mod?.candidates).toBeDefined();
  const { connectionOf } = await import("../../../src/tick/finish.ts");
  const open = connectionOf(w.ctx, "p");
  if (open === null || mod === null) throw new Error("no connection");
  const picks = await mod.candidates(w.ctx, open, ["w1"], "p");
  if (picks === null) throw new Error("tracker unreadable");
  return picks.map((p) => p.card);
}

/** Records the landing of a card: the receipt and the merge time, as a ship leaves them. */
function land(w: ReturnType<typeof world>, card: string) {
  w.store.recordLanding(CardId.parse(card), "a".repeat(40));
  w.store.recordMerge({
    card_id: CardId.parse(card),
    repo: "/r",
    merge_time: NOW + 10_000,
    card_class: "1-3",
  });
}

/** The cards the idle-TL wake names on successive passes, a minute apart. */
async function wakeOrder(w: ReturnType<typeof world>, count: number): Promise<string[]> {
  const { wakeIdleTl } = await import("../../../src/tick/tl-wake.ts");
  w.ctx.config.tick = { groom_wakes_per_hour: 100 };
  w.clock.advance(16 * 60_000);
  const before = w.told.length;
  for (let i = 0; i <= count; i++) {
    w.store.setIdleSince("tl-p", w.clock.now() - 120_000);
    await wakeIdleTl(w.ctx, "p", []);
    w.clock.advance(60_000);
  }
  return w.told.slice(before).map((t) => /A-\d+/.exec(t[2] ?? "")?.[0] ?? "?");
}

/** The pick order of the tick selection, which the idle-TL wake must name in the same order. */
async function order(w: ReturnType<typeof world>) {
  const picked = await cands(w);
  expect(await wakeOrder(w, picked.length)).toEqual(picked);
  return picked;
}

/** A stopped card with a gone session; `reason` ends it as blocked with that block text. */
function stopCard(w: ReturnType<typeof world>, card: string, at: number, reason?: string) {
  const id = `s-${card}`;
  if (reason === undefined) {
    w.session(id, card, "w1", "gone", at);
    return id;
  }
  w.session(id, card, "w1", "running", at);
  w.store.recordSessionExit(id, "blocked");
  w.store.appendEvent("card.blocked", { card, session: id, reason });
  return id;
}

/** One card in each state: A-1 blocked on the Done A-9, A-2 review, A-3 progress, A-4 Todo, A-5 Backlog. */
function mixed() {
  const w = world();
  w.fake.put("A-9", "Done", "dep");
  w.fake.put("A-1", "In Progress", "blocked", "", { blockedByCards: ["A-9"] });
  stopCard(w, "A-1", 2, "waiting for A-9");
  w.fake.put("A-2", "In Review", "review");
  stopCard(w, "A-2", 3);
  w.fake.put("A-3", "In Progress", "progress");
  stopCard(w, "A-3", 4);
  w.fake.put("A-4", "Todo", "todo");
  w.fake.put("A-5", "Backlog", "backlog", "", M1);
  return w;
}

describe("work is picked in a fixed order", () => {
  test("the order is Blocked, In Review, In Progress, Todo, Backlog", async () => {
    expect(await order(mixed())).toEqual(["A-1", "A-2", "A-3", "A-4", "A-5"]);
  });

  test("high priority comes first in Todo and in Backlog", async () => {
    const w = world();
    w.fake.put("A-1", "Todo", "low", "", { priority: 4 });
    w.fake.put("A-2", "Todo", "high", "", { priority: 2 });
    w.fake.put("A-3", "Backlog", "low", "", { ...M1, priority: 4 });
    w.fake.put("A-4", "Backlog", "high", "", { ...M1, priority: 2 });
    expect(await order(w)).toEqual(["A-2", "A-1", "A-4", "A-3"]);
  });

  test("a card is picked only after its dependency is Done", async () => {
    const w = world();
    w.fake.put("A-9", "Todo", "dep");
    w.fake.put("A-2", "Todo", "ready", "", { blockedByCards: ["A-9"] });
    expect(await order(w)).not.toContain("A-2");
    w.fake.put("A-9", "Done", "dep");
    expect(await order(w)).toContain("A-2");
  });

  test("an In Progress or Backlog card with an open dependency is absent until it is Done", async () => {
    const w = world();
    w.fake.put("A-9", "Todo", "dep");
    w.fake.put("A-1", "In Progress", "progress", "", { blockedByCards: ["A-9"] });
    stopCard(w, "A-1", 2);
    w.fake.put("A-2", "Backlog", "backlog", "", { ...M1, blockedByCards: ["A-9"] });
    expect(await order(w)).toEqual(["A-9"]);
    w.fake.put("A-9", "Done", "dep");
    expect(await order(w)).toEqual(["A-1", "A-2"]);
  });

  test("an operator stop holds a Todo card whose newest session it stopped", async () => {
    const w = world();
    w.fake.put("A-1", "Todo", "todo");
    w.session("s1", "A-1", "w1", "gone", 2);
    w.store.recordStopOfGone("s1", "operator", "pause");
    expect(await order(w)).toEqual([]);
  });

  test("a blocked card is picked only when its structured dependency is Done", async () => {
    const w = world();
    w.fake.put("A-8", "Done", "closed");
    w.fake.put("A-9", "In Progress", "dep");
    // No dependency, and a closed card named only in the reason text: stays blocked.
    w.fake.put("A-1", "In Progress", "none");
    stopCard(w, "A-1", 2, "awaiting owner approval for A-8");
    w.fake.put("A-2", "In Progress", "open dependency", "", { blockedByCards: ["A-9"] });
    stopCard(w, "A-2", 3, "waiting");
    expect(await order(w)).toEqual([]);
    w.fake.put("A-9", "Done", "dep");
    expect(await order(w)).toEqual(["A-2"]);
  });

  test("held Backlog cards do not use the groom slots of eligible ones", async () => {
    const w = world();
    w.fake.put("A-9", "Todo", "dep");
    for (const n of [1, 2, 3, 4])
      w.fake.put(`A-${n}`, "Backlog", "held", "", { ...M1, priority: 1, blockedByCards: ["A-9"] });
    w.fake.put("A-5", "Backlog", "free", "", { ...M1, priority: 4 });
    expect(await order(w)).toEqual(["A-9", "A-5"]);
  });

  test("a Todo card whose newest session ended blocked needs its dependency Done", async () => {
    const w = world();
    w.fake.put("A-1", "Todo", "todo");
    stopCard(w, "A-1", 2, "needs a decision");
    expect(await order(w)).toEqual([]);
  });

  test("a Backlog card with a Done dependency and a blocked session goes first", async () => {
    const w = world();
    w.fake.put("A-9", "Done", "dep");
    w.fake.put("A-1", "In Review", "review");
    stopCard(w, "A-1", 2);
    w.fake.put("A-2", "Backlog", "backlog", "", { ...M1, blockedByCards: ["A-9"] });
    stopCard(w, "A-2", 3, "waiting");
    expect(await order(w)).toEqual(["A-2", "A-1"]);
  });

  test("a blocked Backlog card is picked even when four ready cards fill the groom room", async () => {
    const w = world();
    w.fake.put("A-9", "Done", "dep");
    for (const n of [1, 2, 3, 4]) w.fake.put(`A-${n}`, "Todo", "ready");
    w.fake.put("A-5", "Backlog", "backlog", "", { ...M1, blockedByCards: ["A-9"] });
    stopCard(w, "A-5", 2, "waiting");
    expect((await cands(w))[0]).toBe("A-5");
  });

  test("a failed-verify card stays eligible and stale completed work is not named", async () => {
    const w = world();
    w.fake.put("A-1", "In Progress", "landed");
    w.session("s1", "A-1", "w1", "gone", 2);
    land(w, "A-1");
    w.fake.put("A-2", "In Progress", "failed verify");
    w.session("s2", "A-2", "w1", "gone", 3);
    const admitted = w.store.admitVerify(CardId.parse("A-2")).admitted;
    if (admitted === null) throw new Error("verify not admitted");
    w.store.settleVerify(CardId.parse("A-2"), admitted, true, "tests failed");
    expect(w.store.verifyBudget(CardId.parse("A-2")).failures).toBe(1);
    expect(await order(w)).toEqual(["A-2"]);
    expect(w.spawned).toHaveLength(0);
  });

  test("an In Review card is named before Todo and Backlog after its wake suppression ends", async () => {
    const w = world();
    w.fake.put("A-1", "In Review", "review");
    stopCard(w, "A-1", 2);
    w.fake.put("A-2", "Todo", "todo");
    w.fake.put("A-3", "Backlog", "backlog", "", M1);
    w.store.appendEvent("tick.act", {
      key: "tlwake:p:A-1:w1",
      attempt: "x",
      card: "A-1",
      session: null,
      action: "tlwake",
      at: NOW - 20 * 60_000,
    });
    expect(await order(w)).toEqual(["A-1", "A-2", "A-3"]);
  });

  test("a stale landing receipt is not picked and displaces nothing; a reopen is", async () => {
    const w = world();
    w.fake.put("A-1", "In Progress", "landed");
    w.session("s1", "A-1", "w1", "gone", 2);
    w.fake.put("A-4", "In Progress", "unfinished");
    w.session("s4", "A-4", "w1", "gone", 3);
    land(w, "A-1");
    expect(await order(w)).toEqual(["A-4"]);
    w.session("s1b", "A-1", "w1", "gone", NOW + 20_000);
    expect(await order(w)).toContain("A-1");
  });

  test("a card with an operator stop is absent and the others keep their order", async () => {
    const w = mixed();
    w.store.recordStopOfGone("s-A-3", "operator", "pause");
    expect(await order(w)).toEqual(["A-1", "A-2", "A-4", "A-5"]);
  });
});
