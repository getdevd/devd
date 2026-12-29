import { describe, expect, test } from "bun:test";
import { CardId } from "../../../src/core/ids.ts";
import { BUCKET_NAMES, type CardRow, SessionBuckets } from "../../../src/core/store.ts";
import { buildReport } from "../../../src/metrics/report.ts";

function row(id: string, fields: Partial<CardRow> = {}): CardRow {
  return {
    card_id: CardId.parse(id),
    repo: "r",
    card_class: "1-3",
    spawn_time: null,
    merge_time: null,
    wall_time_ms: null,
    input_tokens: null,
    cache_read_tokens: null,
    cache_creation_tokens: null,
    output_tokens: null,
    ...fields,
  };
}

function table(turns: Partial<Record<(typeof BUCKET_NAMES)[number], number>>): SessionBuckets {
  return SessionBuckets.parse(
    Object.fromEntries(
      BUCKET_NAMES.map((n) => [
        n,
        {
          turns: turns[n] ?? 0,
          input_tokens: 0,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
          output_tokens: 0,
        },
      ]),
    ),
  );
}

const only = (r: CardRow, buckets: SessionBuckets | null = null) =>
  buildReport([r], {}, new Map(), [], () => buckets).cards[0];

describe("turns", () => {
  test("sums the turns of the buckets; null without buckets", () => {
    expect(only(row("A"), table({ verify: 3, review: 0, ship: 5 }))?.turns).toBe(8);
    expect(only(row("A"), null)?.turns).toBeNull();
  });
});

describe("cache write ratio and flags", () => {
  const cache = (creation: number | null, read: number | null) =>
    only(row("A", { cache_creation_tokens: creation, cache_read_tokens: read }));

  test("ratio is creation over read, null when either is missing or reads are 0", () => {
    expect(cache(2_000, 100_000)?.cache_write_ratio).toBe(0.02);
    expect(cache(2_000, 0)?.cache_write_ratio).toBeNull();
    expect(cache(null, 100)?.cache_write_ratio).toBeNull();
    expect(cache(100, null)?.cache_write_ratio).toBeNull();
  });

  test("flags cache-churn only over 0.15, by the unrounded quotient", () => {
    expect(cache(16_000, 100_000)?.flags).toEqual(["cache-churn"]);
    expect(cache(15_000, 100_000)?.flags).toEqual([]);
    expect(cache(15_004, 100_000)?.flags).toEqual(["cache-churn"]);
    expect(cache(null, 100_000)?.flags).toEqual([]);
  });
});

describe("median turns", () => {
  test("median of the members that have turns; null when none has", () => {
    const rows = [row("A"), row("B"), row("C")];
    const turns: Record<string, SessionBuckets | null> = {
      A: table({ verify: 10 }),
      B: null,
      C: table({ verify: 30 }),
    };
    const report = buildReport(rows, {}, new Map(), [], (id) => turns[id] ?? null);
    expect(report.classes[0]?.median_turns).toBe(20);
    const none = buildReport(rows, {}, new Map(), [], () => null);
    expect(none.classes[0]?.median_turns).toBeNull();
  });
});
