/** The tick reads only the cards that changed since the last pass; the rest come from the store. */
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Connection } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { err } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { TICK_READS_PER_PASS, TickCalls } from "../../../src/tick/calls.ts";
import { MemoryTracker } from "../../../src/trackers/memory.ts";
import type { TrackerFactory, TrackerState } from "../../../src/trackers/tracker.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const MIN = 60_000;

const STATES: TrackerState[] = [
  { id: "s-todo", name: "Todo" },
  { id: "s-done", name: "Done", type: "completed" },
];

const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "TEAM",
  api_key_env: "DEVD_TEST_KEY",
  states: { ready: "Todo", in_progress: "Doing", in_review: "Checking", done: "Done" },
};

/** A memory tracker that counts the requests that reach it. */
class CountingTracker extends MemoryTracker {
  cardReads: string[] = [];
  queries: (number | undefined)[] = [];
  failQuery = false;
  constructor() {
    super(STATES);
  }
  override card(id: LinearId): ReturnType<MemoryTracker["card"]> {
    this.cardReads.push(id);
    return super.card(id);
  }
  override cardsInStates(
    ids: readonly string[],
    since?: number,
  ): ReturnType<MemoryTracker["cardsInStates"]> {
    this.queries.push(since);
    if (this.failQuery) return Promise.resolve(err({ kind: "request-failed", detail: "down" }));
    return super.cardsInStates(ids, since);
  }
  /** An outside write: the tracker stamps the card with its update time. */
  async change(id: string, description: string): Promise<void> {
    await this.updateCard(LinearId.parse(id), { description });
  }
}

type ChangedCardsClass = typeof import("../../../src/tick/changed-cards.ts").ChangedCards;

/** The new module loads inside the test, so a base without it fails by assertion. */
async function lib(): Promise<ChangedCardsClass> {
  const m = await import("../../../src/tick/changed-cards.ts").catch(() => null);
  expect(m?.ChangedCards).toBeDefined();
  if (m === null) throw new Error("the changed-cards module is missing");
  return m.ChangedCards;
}

async function world(cards = 30) {
  const ChangedCards = await lib();
  const clock = new FakeClock(START);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const tracker = new CountingTracker();
  tracker.clock = clock;
  for (let i = 1; i <= cards; i++) tracker.put(`A-${i}`, "Todo", `card ${i}`, `text ${i}`);
  const factory: TrackerFactory = () => tracker;
  /** One pass: a new TickCalls and cache, as a new process makes them. */
  async function pass(ids: string[], audit?: { reads: number }) {
    const calls = new TickCalls(clock);
    calls.cardCache = new ChangedCards(store, clock, clock.now(), undefined, audit?.reads);
    const t = calls.tracker(factory)("c", connection, "key");
    const out = new Map<string, string>();
    const errors: string[] = [];
    for (const id of ids) {
      try {
        const res = await t.card(LinearId.parse(id));
        if (res.ok) out.set(id, res.value.description);
      } catch (e) {
        errors.push(e instanceof Error ? e.message : String(e));
      }
    }
    if (audit !== undefined) await calls.auditCache();
    calls.cardCache.report(store);
    const events = store.eventsOfKind("tick.card-reads");
    return { calls, t, out, errors, event: events[events.length - 1]?.data };
  }
  return { clock, store, tracker, pass, ChangedCards };
}

const ids = (n: number) => Array.from({ length: n }, (_, i) => `A-${i + 1}`);

test("C1: 30 cached unchanged cards cost 0 card reads, 1 change query and no deferral", async () => {
  const w = await world();
  // The cap is 24 reads, so the cache takes two passes to fill.
  await w.pass(ids(24));
  await w.pass(ids(30).slice(24));
  w.clock.advance(MIN);
  const reads = w.tracker.cardReads.length;
  const queries = w.tracker.queries.length;
  const p = await w.pass(ids(30));
  expect(w.tracker.cardReads.length - reads).toBe(0);
  expect(w.tracker.queries.length - queries).toBe(1);
  expect(p.errors).toEqual([]);
  expect(p.event).toMatchObject({ read: 0, cached: 30 });
  expect(w.store.eventsOfKind("tick.read-deferred").length).toBe(0);
});

test("C2: only the cards that changed are read again", async () => {
  const w = await world();
  await w.pass(ids(24));
  await w.pass(ids(30).slice(24));
  w.clock.advance(MIN);
  await w.tracker.change("A-3", "new three");
  await w.tracker.change("A-9", "new nine");
  const before = w.tracker.cardReads.length;
  const p = await w.pass(ids(30));
  expect(w.tracker.cardReads.slice(before).sort()).toEqual(["A-3", "A-9"]);
  expect(p.out.get("A-3")).toBe("new three");
  expect(p.out.get("A-9")).toBe("new nine");
  expect(p.out.get("A-4")).toBe("text 4");
  expect(p.event).toMatchObject({ changed: 2, read: 2, cached: 28 });
  w.clock.advance(MIN);
  const again = await w.pass(ids(30));
  expect(again.event).toMatchObject({ read: 0, cached: 30 });
  expect(again.out.get("A-3")).toBe("new three");
});

test("C3: a never-cached card is read; the cap defers changed reads; cached answers go on", async () => {
  const w = await world();
  // 24 cards and A-25 are cached; A-27 never was.
  await w.pass(ids(24));
  await w.pass(["A-25", "A-26"]);
  w.clock.advance(MIN);
  for (const id of [...ids(24), "A-26"]) await w.tracker.change(id, `new ${id}`);
  const before = w.tracker.cardReads.length;
  // 24 changed reads use the cap; the 25th changed read defers; the unchanged cached A-25
  // still answers after that, with no tracker read.
  const p = await w.pass([...ids(24), "A-26", "A-25"]);
  expect(p.errors).toHaveLength(1);
  expect(p.errors[0]).toContain(`already started ${TICK_READS_PER_PASS} reads`);
  expect(p.out.get("A-25")).toBe("text 25");
  expect(w.tracker.cardReads.slice(before)).not.toContain("A-25");
  expect(p.event).toMatchObject({ read: TICK_READS_PER_PASS, cached: 1 });
  // A card never cached is read although it is not in the changed set.
  w.clock.advance(MIN);
  const q = await w.pass(["A-27"]);
  expect(q.out.get("A-27")).toBe("text 27");
  expect(q.event).toMatchObject({ read: 1, cached: 0, unseen: 1, changed: 0 });
});

test("C4: a failed change query keeps the cursor and sends every read to the tracker", async () => {
  const w = await world(5);
  await w.pass(ids(5));
  const cursor = w.store.tickCardSync("c").cursor;
  expect(cursor).toBe(START);
  w.clock.advance(MIN);
  w.tracker.failQuery = true;
  const before = w.tracker.cardReads.length;
  const p = await w.pass(ids(5));
  expect(w.tracker.cardReads.length - before).toBe(5);
  expect(w.store.tickCardSync("c").cursor).toBe(cursor);
  expect(p.event).toMatchObject({ read: 5, cached: 0, query_ok: false });
  // The next good query still covers the whole gap.
  w.clock.advance(MIN);
  w.tracker.failQuery = false;
  await w.tracker.change("A-2", "late");
  const q = await w.pass(ids(5));
  expect(w.tracker.queries.at(-1)).toBe(cursor ?? undefined);
  expect(q.out.get("A-2")).toBe("late");
});

test("C4: the cursor is the pass start, so a card updated during the pass is in the next set", async () => {
  const w = await world(3);
  await w.pass(ids(3));
  w.clock.advance(MIN);
  const start = w.clock.now();
  const calls = new TickCalls(w.clock);
  calls.cardCache = new w.ChangedCards(w.store, w.clock, start);
  const t = calls.tracker(() => w.tracker)("c", connection, "key");
  await t.card(LinearId.parse("A-1"));
  w.clock.advance(5_000);
  await w.tracker.change("A-2", "during");
  expect(w.store.tickCardSync("c").cursor).toBe(start);
  w.clock.advance(MIN);
  const next = await w.pass(ids(3));
  expect(next.out.get("A-2")).toBe("during");
});

const HOURS7 = 7 * 60 * MIN;

/** 3 cards cached by pass 1; the clock then moves 7 hours, with the audit listing not due. */
async function sevenHours() {
  const w = await world(3);
  await w.pass(ids(3));
  w.clock.advance(HOURS7);
  w.store.setTickCardSync("c", { audit_at: w.clock.now() - MIN });
  return w;
}

test("C1: 7 hours later, with no audit due and none changed, 3 cached cards cost 0 reads and no sweep", async () => {
  const w = await sevenHours();
  const reads = w.tracker.cardReads.length;
  const p = await w.pass(ids(3), { reads: 0 });
  expect(w.tracker.cardReads.length - reads).toBe(0);
  expect(p.event).toMatchObject({ cached: 3, read: 0 });
  expect(p.event).not.toHaveProperty("sweep");
});

test("C2: a failed change query answers nothing and the cursor stays", async () => {
  const w = await sevenHours();
  const cursor = w.store.tickCardSync("c").cursor;
  w.tracker.failQuery = true;
  const reads = w.tracker.cardReads.length;
  const p = await w.pass(ids(3), { reads: 0 });
  expect(w.tracker.cardReads.length - reads).toBe(3);
  expect(p.event).toMatchObject({ cached: 0, query_ok: false });
  expect(w.store.tickCardSync("c").cursor).toBe(cursor);
});

test("C2: one changed card is the only card read after 7 hours", async () => {
  const w = await sevenHours();
  await w.tracker.change("A-2", "new two");
  const reads = w.tracker.cardReads.length;
  const p = await w.pass(ids(3), { reads: 0 });
  expect(w.tracker.cardReads.slice(reads)).toEqual(["A-2"]);
  expect(p.out.get("A-2")).toBe("new two");
  expect(p.event).toMatchObject({ changed: 1, cached: 2, read: 1 });
});

test("C2: a cached card with an open blocker is read in the 7-hour pass", async () => {
  const w = await world(0);
  w.tracker.put("A-1", "Todo", "blocker", "a");
  w.tracker.put("B-1", "Todo", "blocked", "b", { blockedByCards: ["A-1"] });
  await w.pass(["A-1", "B-1"]);
  w.clock.advance(HOURS7);
  w.store.setTickCardSync("c", { audit_at: w.clock.now() - MIN });
  const reads = w.tracker.cardReads.length;
  const p = await w.pass(["A-1", "B-1"], { reads: 0 });
  expect(w.tracker.cardReads.slice(reads)).toEqual(["B-1"]);
  expect(p.event).toMatchObject({ blocked: 1, cached: 1, read: 1 });
});

test("C2: the audit listing finds a change the query missed and names it in tick.cache-defect", async () => {
  const w = await sevenHours();
  w.tracker.updatedAt.set("A-1", w.clock.now() - 1);
  w.store.setTickCardSync("c", { audit_at: w.clock.now() - 31 * MIN });
  const orig = w.tracker.cardsInStates.bind(w.tracker);
  w.tracker.cardsInStates = async (i, since) => {
    const res = await orig(i, since);
    return res.ok ? { ok: true, value: res.value.filter((c) => c.id !== "A-1") } : res;
  };
  const p = await w.pass(ids(3), { reads: 0 });
  expect(w.store.eventsOfKind("tick.cache-defect").map((e) => e.data)).toEqual([
    { connection: "c", card: "A-1", fields: ["updatedAt"], mechanism: "change query" },
  ]);
  expect(w.store.tickCachedCard("c", "A-1")).toBeNull();
  expect(p.event).toMatchObject({ defects: 1 });
});

function configWorld() {
  const home = homeWith({ projects: { devd: { repo: tempDir() } } });
  mkdirSync(join(home, ".devd", "locks"));
  return { home, file: join(home, ".devd", "config.json") };
}
const setKey = (w: ReturnType<typeof configWorld>, key: string, value: string) =>
  run(["config", "set", key, value], {
    home: w.home,
    clock: new FakeClock(START),
    env: { DEVD_ROLE: "tl" },
  });

test("C3: the removed sweep key is refused; the audit keys still take 5", async () => {
  const w = configWorld();
  const bad = await setKey(w, "tick.full_sweep_minutes", "30");
  expect(bad.code).not.toBe(0);
  expect(`${bad.out}${bad.err}`).toContain("tick.full_sweep_minutes");
  for (const key of ["tick.cache_audit_minutes", "tick.cache_audit_reads"])
    expect((await setKey(w, key, "5")).code).toBe(0);
  expect(JSON.parse(readFileSync(w.file, "utf8")).tick).toEqual({
    cache_audit_minutes: 5,
    cache_audit_reads: 5,
  });
});

test("C6: a move or comment by the tick drops the cached copy", async () => {
  const w = await world(3);
  await w.pass(ids(3));
  w.clock.advance(MIN);
  const calls = new TickCalls(w.clock);
  calls.cardCache = new w.ChangedCards(w.store, w.clock, w.clock.now());
  const t = calls.tracker(() => w.tracker)("c", connection, "key");
  expect((await t.card(LinearId.parse("A-1"))).ok).toBe(true);
  expect(w.tracker.cardReads.filter((x) => x === "A-1")).toHaveLength(1);
  await t.comment(LinearId.parse("A-1"), "hello");
  await t.setState(LinearId.parse("A-2"), "s-done");
  expect(w.store.tickCachedCard("c", "A-1")).toBeNull();
  expect(w.store.tickCachedCard("c", "A-2")).toBeNull();
  expect(w.store.tickCachedCard("c", "A-3")).not.toBeNull();
  const before = w.tracker.cardReads.length;
  await t.card(LinearId.parse("A-1"));
  await t.card(LinearId.parse("A-2"));
  await t.card(LinearId.parse("A-3"));
  expect(w.tracker.cardReads.slice(before)).toEqual(["A-1", "A-2"]);
});
