/** The tick never answers a card from its cache while the card has an open blocker. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Connection } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { ChangedCards } from "../../../src/tick/changed-cards.ts";
import { MemoryTracker } from "../../../src/trackers/memory.ts";
import type { TrackerFactory, TrackerState } from "../../../src/trackers/tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const MIN = 60_000;

const STATES: TrackerState[] = [
  { id: "s-todo", name: "Todo", type: "unstarted" },
  { id: "s-doing", name: "In Progress", type: "started" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-canceled", name: "Canceled", type: "canceled" },
];

const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "TEAM",
  api_key_env: "DEVD_TEST_KEY",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "Checking", done: "Done" },
};

class CountingTracker extends MemoryTracker {
  cardReads: string[] = [];
  constructor() {
    super(STATES);
  }
  override card(id: LinearId): ReturnType<MemoryTracker["card"]> {
    this.cardReads.push(id);
    return super.card(id);
  }
  reads(id: string): number {
    return this.cardReads.filter((r) => r === id).length;
  }
}

function world() {
  const clock = new FakeClock(START);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const tracker = new CountingTracker();
  tracker.clock = clock;
  const factory: TrackerFactory = () => tracker;
  async function pass(ids: string[]) {
    const calls = new TickCalls(clock);
    calls.cardCache = new ChangedCards(store, clock, clock.now());
    const t = calls.tracker(factory)("c", connection, "key");
    const out = new Map<string, Awaited<ReturnType<typeof t.card>>>();
    const errors: string[] = [];
    for (const id of ids) {
      try {
        out.set(id, await t.card(LinearId.parse(id)));
      } catch (e) {
        errors.push(e instanceof Error ? e.message : String(e));
      }
    }
    calls.cardCache.report(store);
    const events = store.eventsOfKind("tick.card-reads");
    return { out, errors, event: events[events.length - 1]?.data };
  }
  /** Moves a card as an outside user does, and keeps its own update time as the blocked card's. */
  function move(id: string, stateId: string) {
    const before = tracker.updatedAt.get(id);
    return tracker.setState(LinearId.parse(id), stateId).then(() => before);
  }
  return { clock, store, tracker, pass, move };
}

/** B is blocked by A (a live link); both are cached by one pass. */
async function blockedPair(blockerState = "In Progress") {
  const w = world();
  w.tracker.put("A-1", blockerState, "blocker", "a");
  w.tracker.put("B-1", "Todo", "blocked", "b", { blockedByCards: ["A-1"] });
  await w.pass(["A-1", "B-1"]);
  w.clock.advance(MIN);
  return w;
}

function openBlockers(r: Awaited<ReturnType<ReturnType<typeof world>["pass"]>>["out"], id: string) {
  const res = r.get(id);
  return res?.ok ? res.value.blockedBy.filter((b) => !b.done).length : -1;
}

test("C1: a blocker that is Done frees the blocked card with no change of its update time", async () => {
  const w = await blockedPair();
  const bTime = w.tracker.updatedAt.get("B-1");
  await w.move("A-1", "s-done");
  expect(w.tracker.updatedAt.get("B-1")).toBe(bTime);
  const reads = w.tracker.reads("B-1");
  const p = await w.pass(["B-1"]);
  expect(w.tracker.reads("B-1") - reads).toBe(1);
  expect(openBlockers(p.out, "B-1")).toBe(0);
  expect(p.event).toMatchObject({ read: 1, blocked: 1 });
});

test("C2: a Canceled blocker frees it too; an open one is read every pass; a closed one stops the reads", async () => {
  const w = await blockedPair();
  await w.move("A-1", "s-canceled");
  const p = await w.pass(["B-1"]);
  expect(openBlockers(p.out, "B-1")).toBe(0);

  const open = await blockedPair();
  for (let i = 0; i < 3; i++) {
    const reads = open.tracker.reads("B-1");
    const q = await open.pass(["B-1"]);
    expect(open.tracker.reads("B-1") - reads).toBe(1);
    expect(openBlockers(q.out, "B-1")).toBe(1);
    expect(q.event).toMatchObject({ blocked: 1 });
    open.clock.advance(MIN);
  }
  await open.move("A-1", "s-done");
  await open.pass(["B-1"]);
  open.clock.advance(MIN);
  const reads = open.tracker.reads("B-1");
  const last = await open.pass(["B-1"]);
  expect(open.tracker.reads("B-1") - reads).toBe(0);
  expect(last.event).toMatchObject({ read: 0, blocked: 0, cached: 1 });
});

test("C3: an incomplete blocker list is read; no blocker and only closed blockers are not", async () => {
  const w = world();
  w.tracker.put("C-1", "Todo", "c", "c", { blockersComplete: false });
  w.tracker.put("C-2", "Todo", "none", "n");
  w.tracker.put("C-3", "Todo", "closed", "x", {
    blockedBy: [{ id: LinearId.parse("Z-1"), done: true }],
  });
  await w.pass(["C-1", "C-2", "C-3"]);
  w.clock.advance(MIN);
  const p = await w.pass(["C-1", "C-2", "C-3"]);
  expect(w.tracker.reads("C-1")).toBe(2);
  expect(w.tracker.reads("C-2")).toBe(1);
  expect(w.tracker.reads("C-3")).toBe(1);
  expect(p.event).toMatchObject({ read: 1, blocked: 1, cached: 2 });
});

test("C4: blocked reads count against the cap; a changed blocked card is read once", async () => {
  const w = world();
  w.tracker.put("A-1", "In Progress", "blocker", "a");
  const ids = Array.from({ length: 30 }, (_, i) => `B-${i + 1}`);
  for (const id of ids) w.tracker.put(id, "Todo", id, id, { blockedByCards: ["A-1"] });
  await w.pass(ids.slice(0, 24));
  await w.pass(ids.slice(24));
  w.clock.advance(MIN);
  const before = w.tracker.cardReads.length;
  const p = await w.pass(ids);
  expect(w.tracker.cardReads.length - before).toBe(24);
  expect(p.errors.length).toBe(6);
  expect(p.errors[0]).toContain("already started 24 reads");
  expect(p.event).toMatchObject({ read: 24, blocked: 24 });

  // A blocked card that also changed is read once and is not counted as blocked.
  w.clock.advance(MIN);
  await w.tracker.updateCard(LinearId.parse("B-1"), { description: "new" });
  const again = await w.pass(["B-1"]);
  expect(again.event).toMatchObject({ read: 1, blocked: 0, changed: 1 });
});
