import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { eventReadCounts, Store } from "../../../src/core/store.ts";
import { FLEET_EVENT_KINDS } from "../../../src/metrics/fleet.ts";
import { readPatternInput } from "../../../src/metrics/patterns.ts";
import * as measures from "../../../src/metrics/retro-measures.ts";
import { tempDir } from "../../helpers/tmp.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;
/** The most event rows one reader may fetch here, whatever the size of the table. */
const MAX_FETCHED = 1_000;

/** Adds `n` old events of the fleet kinds straight to the table, which is fast enough for millions. */
function addOld(path: string, n: number): void {
  const db = new Database(path);
  // The indexes only slow a bulk insert, and the count of rows read does not depend on them.
  const indexes = z
    .array(z.strictObject({ name: z.string() }))
    .parse(
      db
        .query(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'events' AND sql IS NOT NULL",
        )
        .all(),
    );
  for (const { name } of indexes) db.run(`DROP INDEX IF EXISTS "${name}"`);
  const kinds = JSON.stringify(FLEET_EVENT_KINDS);
  db.query(
    `WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM seq WHERE i < $n)
     INSERT INTO events (at, kind, data)
     SELECT $at + i, json_extract($kinds, '$[' || (i % ${FLEET_EVENT_KINDS.length}) || ']'), '{}' FROM seq`,
  ).run({ n, at: NOW - 365 * DAY, kinds });
  db.close();
}

describe("the retro input reads a bounded number of rows", () => {
  test("1 million and 2 million old events add no row to the input", () => {
    // The reader is not exported before the change, so the test fails by this assertion there.
    expect(typeof measures.readMeasureInput).toBe("function");
    const dir = tempDir();
    const path = join(dir, "devd.db");
    const opened = Store.open(path, new FakeClock(NOW - DAY));
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    for (let i = 0; i < 50; i++) store.appendEvent("card.moved", { card: `C-${i}` });
    // The rows the store fetched, counted at its query boundary: a reader that fetched every
    // row and filtered in memory would show the whole table here.
    const read = () => {
      const before = eventReadCounts().total;
      const patterns = readPatternInput(store, NOW).events.length;
      const middle = eventReadCounts().total;
      const input = measures.readMeasureInput(store, Config.parse({}), NOW, measures.MEASURE_DAYS);
      return {
        patterns: patterns,
        measures: input.events.length,
        fetchedByPatterns: middle - before,
        fetchedByMeasures: eventReadCounts().total - middle,
      };
    };
    const base = read();
    expect(base.patterns).toBe(50);
    expect(base.measures).toBe(50);
    expect(base.fetchedByPatterns).toBeLessThanOrEqual(MAX_FETCHED);
    expect(base.fetchedByMeasures).toBeLessThanOrEqual(MAX_FETCHED);
    addOld(path, 1_000_000);
    const million = read();
    addOld(path, 1_000_000);
    const two = read();
    expect(million).toEqual(base);
    expect(two).toEqual(base);
    store.close();
  }, 120_000);
});
