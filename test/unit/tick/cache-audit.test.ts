/** The tick audits its card cache: a listing of update times and a rotating full re-read. */
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Connection } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { err } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { ChangedCards } from "../../../src/tick/changed-cards.ts";
import { MemoryTracker } from "../../../src/trackers/memory.ts";
import type { TrackerFactory, TrackerState } from "../../../src/trackers/tracker.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const MIN = 60_000;

const STATES: TrackerState[] = [
  { id: "s-todo", name: "Todo", type: "unstarted" },
  { id: "s-done", name: "Done", type: "completed" },
];

const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "TEAM",
  api_key_env: "DEVD_TEST_KEY",
  states: { ready: "Todo", in_progress: "Doing", in_review: "Checking", done: "Done" },
};

class CountingTracker extends MemoryTracker {
  cardReads: string[] = [];
  listings = 0;
  failListing = false;
  /** Cards the change query does not list, as when the tracker misses a change. */
  readonly hidden = new Set<string>();
  constructor() {
    super(STATES);
  }
  override card(id: LinearId): ReturnType<MemoryTracker["card"]> {
    this.cardReads.push(id);
    return super.card(id);
  }
  override async cardsInStates(
    ids: readonly string[],
    since?: number,
  ): ReturnType<MemoryTracker["cardsInStates"]> {
    const res = await super.cardsInStates(ids, since);
    return res.ok ? { ok: true, value: res.value.filter((c) => !this.hidden.has(c.id)) } : res;
  }
  override openCardTimes(
    ids: readonly string[],
    pageSize?: number,
  ): ReturnType<MemoryTracker["openCardTimes"]> {
    this.listings++;
    if (this.failListing) return Promise.resolve(err({ kind: "request-failed", detail: "down" }));
    return super.openCardTimes(ids, pageSize);
  }
}

type Opts = { minutes?: number; reads?: number };

function world(cards: number, opts: Opts = {}) {
  // A tree without the audit fails here by assertion, not by a missing method.
  expect(typeof MemoryTracker.prototype.openCardTimes).toBe("function");
  expect(typeof TickCalls.prototype.auditCache).toBe("function");
  const clock = new FakeClock(START);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const tracker = new CountingTracker();
  tracker.clock = clock;
  for (let i = 1; i <= cards; i++) tracker.put(`A-${i}`, "Todo", `card ${i}`, `text ${i}`);
  const factory: TrackerFactory = () => tracker;
  /** One pass: ask for `ids`, then run the audit, then write the report. */
  async function pass(ids: string[] = [], audit = true) {
    const calls = new TickCalls(clock);
    calls.cardCache = new ChangedCards(store, clock, clock.now(), opts.minutes, opts.reads);
    const t = calls.tracker(factory)("c", connection, "key");
    const out = new Map<string, string>();
    for (const id of ids) {
      const res = await t.card(LinearId.parse(id));
      if (res.ok) out.set(id, res.value.description);
    }
    if (audit) await calls.auditCache();
    calls.cardCache.report(store);
    const events = store.eventsOfKind("tick.card-reads");
    return { calls, t, out, event: events[events.length - 1]?.data };
  }
  const defects = () => store.eventsOfKind("tick.cache-defect").map((e) => e.data);
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `A-${i + 1}`);
  return { clock, store, tracker, pass, defects, ids };
}

test("C5: a newer tracker time the change query missed is a defect; the copy is dropped", async () => {
  const w = world(2);
  await w.pass(["A-1", "A-2"], false);
  w.clock.advance(MIN);
  w.tracker.updatedAt.set("A-1", w.clock.now() - 1);
  w.tracker.hidden.add("A-1");
  await w.tracker.updateCard(LinearId.parse("A-2"), { description: "own change" });
  w.clock.advance(MIN);
  const reads = w.tracker.cardReads.length;
  const p = await w.pass(["A-2"], true);
  expect(w.defects()).toEqual([
    { connection: "c", card: "A-1", fields: ["updatedAt"], mechanism: "change query" },
  ]);
  expect(p.event).toMatchObject({ defects: 1 });
  expect(w.store.tickCachedCard("c", "A-1")).toBeNull();
  expect(w.tracker.cardReads.slice(reads).includes("A-1")).toBe(false);
  expect(w.store.messagesSince(0)).toEqual([]);

  w.tracker.hidden.clear();
  const read = await w.pass(["A-1"], false);
  expect(read.out.get("A-1")).toBe("text 1");
  expect(w.tracker.cardReads.at(-1)).toBe("A-1");
  w.clock.advance(31 * MIN);
  await w.pass(["A-2"], true);
  expect(w.defects().length).toBe(1);
});

test("C6: the rotating re-read reads every card once in ceil(N/2) passes and finds a relation change", async () => {
  const w = world(6);
  await w.pass(w.ids(6), false);
  w.clock.advance(MIN);
  // A relation changes with no new update time.
  w.tracker.put("A-4", "Todo", "card 4", "text 4", {
    blocks: [{ id: LinearId.parse("Z-9"), open: true, started: false }],
  });
  const reads: string[] = [];
  for (let i = 0; i < 3; i++) {
    const before = w.tracker.cardReads.length;
    const p = await w.pass([], true);
    reads.push(...w.tracker.cardReads.slice(before));
    expect(p.event).toMatchObject({ read: 2 });
    expect(z.object({ audit_checked: z.number().min(2) }).safeParse(p.event).success).toBe(true);
    w.clock.advance(MIN);
  }
  expect(reads).toEqual(["A-1", "A-2", "A-3", "A-4", "A-5", "A-6"]);
  const found = w.defects();
  expect(found.length).toBe(1);
  expect(found[0]).toMatchObject({ card: "A-4", mechanism: "unknown" });
  expect(found[0]?.fields).toContain("blocks");
});

test("C7: an open card with no cached copy is no defect and costs no read", async () => {
  const w = world(3);
  await w.pass(["A-1"], false);
  w.clock.advance(MIN);
  const reads = w.tracker.cardReads.length;
  await w.pass([], true);
  expect(w.defects()).toEqual([]);
  expect(w.tracker.cardReads.slice(reads)).toEqual(["A-1"]);
  expect(w.tracker.listings).toBe(1);
});

test("C8: matching cards give no defect; a failed listing moves nothing; re-reads obey the cap", async () => {
  const w = world(6);
  await w.pass(w.ids(6), false);
  for (let i = 0; i < 3; i++) {
    w.clock.advance(MIN);
    const before = w.tracker.cardReads.length;
    const p = await w.pass([], true);
    expect(w.tracker.cardReads.length - before).toBe(2);
    expect(p.event).toMatchObject({ defects: 0 });
  }
  expect(w.defects()).toEqual([]);

  const f = world(4);
  await f.pass(f.ids(4), false);
  f.clock.advance(MIN);
  f.tracker.failListing = true;
  f.tracker.updatedAt.set("A-4", f.clock.now() - 1);
  const p = await f.pass([], true);
  expect(f.defects()).toEqual([]);
  expect(f.store.tickCardSync("c").audit_at).toBeNull();
  expect(p.event).toMatchObject({ defects: 0 });

  // The cap is used by other reads: the audit starts none.
  const c = world(31);
  await c.pass(c.ids(24), false);
  await c.pass(c.ids(30).slice(24), false);
  c.clock.advance(MIN);
  for (let i = 1; i <= 24; i++) c.tracker.updatedAt.set(`A-${i}`, c.clock.now());
  c.clock.advance(MIN);
  const q = await c.pass(c.ids(30), true);
  expect(q.event).toMatchObject({ read: 24 });
  const next = await q.t.card(LinearId.parse("A-31")).catch((e: unknown) => e);
  expect(next).toBeInstanceOf(Error);
  expect(String(next)).toContain("already started 24 reads");
  expect(c.tracker.listings).toBe(1);
});

test("C9: the audit runs when its minutes have passed", async () => {
  const w = world(2);
  await w.pass(["A-1"], false);
  await w.pass([], true);
  expect(w.tracker.listings).toBe(1);
  w.clock.advance(29 * MIN);
  await w.pass([], true);
  expect(w.tracker.listings).toBe(1);
  w.clock.advance(2 * MIN);
  await w.pass([], true);
  expect(w.tracker.listings).toBe(2);

  const ten = world(2, { minutes: 10 });
  await ten.pass([], true);
  ten.clock.advance(11 * MIN);
  await ten.pass([], true);
  expect(ten.tracker.listings).toBe(2);
});

test("C9: the two audit keys take a positive whole number only", async () => {
  const home = homeWith({ projects: { devd: { repo: tempDir() } } });
  mkdirSync(join(home, ".devd", "locks"));
  const set = (key: string, value: string) =>
    run(["config", "set", key, value], {
      home,
      clock: new FakeClock(START),
      env: { DEVD_ROLE: "tl" },
    });
  for (const key of ["tick.cache_audit_minutes", "tick.cache_audit_reads"]) {
    const bad = await set(key, "0");
    expect(bad.code).not.toBe(0);
    expect(`${bad.out}${bad.err}`).toContain(key);
    expect((await set(key, "5")).code).toBe(0);
  }
  const file = JSON.parse(readFileSync(join(home, ".devd", "config.json"), "utf8"));
  expect(file.tick.cache_audit_minutes).toBe(5);
  expect(file.tick.cache_audit_reads).toBe(5);
});
