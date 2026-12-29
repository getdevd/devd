import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Store } from "../../../src/core/store.ts";
import * as storeModule from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const DAY = 24 * 60 * 60 * 1000;
const EVENT_RETENTION_MS = 14 * DAY;
const PRUNED_EVENT_KINDS = [
  "tick.run",
  "tick.flag",
  "machine.disk-read",
  "card.restore-checked",
  "tick.deferral",
  "session.idle",
];
const NOW = 1_800_000_000_000;

function open(clock: FakeClock, path = join(tempDir(), "devd.db")): Store {
  const s = storeModule.Store.open(path, clock);
  if (!s.ok) throw new Error(s.error.kind);
  expect(typeof s.value.pruneEvents).toBe("function");
  return s.value;
}

const count = (s: Store, kind: string) => s.eventsOfKind(kind).length;

describe("pruneEvents", () => {
  test("deletes only old rows of the high-volume kinds", () => {
    const clock = new FakeClock(NOW - 20 * DAY);
    const s = open(clock);
    const others = ["card.moved", "card.done", "tick.beat", "session.exit", "card.landed"];
    for (const k of [...PRUNED_EVENT_KINDS, ...others]) s.appendEvent(k, {});
    clock.advance(20 * DAY - EVENT_RETENTION_MS + 1000); // the old rows are now just past 14 days
    for (const k of [...PRUNED_EVENT_KINDS, ...others]) s.appendEvent(k, {});
    clock.advance(EVENT_RETENTION_MS - 1000);
    expect(clock.now()).toBe(NOW);
    expect(s.pruneEvents(NOW)).toBe(PRUNED_EVENT_KINDS.length);
    for (const k of PRUNED_EVENT_KINDS) expect(count(s, k)).toBe(1);
    for (const k of others) expect(count(s, k)).toBe(2);
    expect(s.pruneEvents(NOW)).toBe(0);
    s.close();
  });

  test("a row exactly at the limit is kept", () => {
    const clock = new FakeClock(NOW - EVENT_RETENTION_MS);
    const s = open(clock);
    s.appendEvent("tick.run", {});
    expect(s.pruneEvents(NOW)).toBe(0);
    s.close();
  });

  test("deletes at most one batch per call and the rest later", () => {
    const clock = new FakeClock(NOW - 30 * DAY);
    const path = join(tempDir(), "devd.db");
    const s = open(clock, path);
    const extra = 123;
    // One statement for the bulk rows: a loop of single inserts is slow on a loaded host.
    const raw = new Database(path);
    raw
      .query(
        `WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM seq WHERE i < $n)
         INSERT INTO events (at, kind, data) SELECT $at, 'tick.flag', '{}' FROM seq`,
      )
      .run({ n: storeModule.PRUNE_BATCH + extra, at: clock.now() });
    raw.close();
    s.appendEvent("card.moved", {});
    expect(s.pruneEvents(NOW)).toBe(storeModule.PRUNE_BATCH);
    expect(count(s, "tick.flag")).toBe(extra);
    expect(s.pruneEvents(NOW)).toBe(extra);
    expect(count(s, "tick.flag")).toBe(0);
    expect(count(s, "card.moved")).toBe(1);
    s.close();
  });

  test("is a no-op on an empty or fresh store", () => {
    const clock = new FakeClock(NOW);
    const s = open(clock);
    expect(s.pruneEvents(NOW)).toBe(0);
    s.appendEvent("tick.run", {});
    expect(s.pruneEvents(NOW)).toBe(0);
    expect(count(s, "tick.run")).toBe(1);
    s.close();
  });
});
