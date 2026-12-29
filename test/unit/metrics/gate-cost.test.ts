import { describe, expect, test } from "bun:test";
import { CardId } from "../../../src/core/ids.ts";
import type { CardRow } from "../../../src/core/store.ts";
import type { GateEvent } from "../../../src/metrics/report.ts";

type ReportModule = typeof import("../../../src/metrics/report.ts");

/** Loads the module inside the test, so a base without the fields fails by assertion. */
async function loadBuild(): Promise<ReportModule["buildReport"]> {
  const mod = await import("../../../src/metrics/report.ts").catch(() => null);
  expect(mod?.buildReport).toBeDefined();
  if (mod === null) throw new Error("src/metrics/report.ts does not load");
  return mod.buildReport;
}

function row(id: string, over: Partial<CardRow> = {}): CardRow {
  return {
    card_id: CardId.parse(id),
    repo: "example-handle2/sandbox",
    card_class: null,
    spawn_time: null,
    merge_time: null,
    wall_time_ms: null,
    input_tokens: 10,
    cache_read_tokens: 20,
    cache_creation_tokens: 0,
    output_tokens: 5,
    ...over,
  };
}

const call = (card: string, data: Record<string, unknown> = {}): GateEvent => ({
  kind: "review.call",
  data: {
    card,
    outcome: "PASS",
    input_tokens: 100,
    cache_read_tokens: 10,
    cache_creation_tokens: 0,
    output_tokens: 5,
    ...data,
  },
});
const NULLS = {
  input_tokens: null,
  cache_read_tokens: null,
  cache_creation_tokens: null,
  output_tokens: null,
};
const attempt = (card: string, outcome: string, duration_ms: number): GateEvent => ({
  kind: "verify.attempt",
  data: { card, attempt: 1, outcome, duration_ms, error_code: null },
});

const THREE_AND_ONE_UNMETERED: GateEvent[] = [
  call("A-1", {
    input_tokens: 1,
    cache_read_tokens: 2,
    cache_creation_tokens: 3,
    output_tokens: 4,
  }),
  call("A-1", {
    input_tokens: 10,
    cache_read_tokens: 20,
    cache_creation_tokens: 0,
    output_tokens: 40,
  }),
  call("A-1", {
    outcome: "rate-limited",
    input_tokens: 100,
    cache_read_tokens: 200,
    cache_creation_tokens: 0,
    output_tokens: 400,
  }),
  call("A-1", { outcome: "no-verdict", ...NULLS }),
  call("B-2", { input_tokens: 9999 }),
];

describe("review figures", () => {
  test("count every call, leave unmetered calls out of the sums", async () => {
    const buildReport = await loadBuild();
    const line = buildReport([row("A-1")], {}, new Map(), THREE_AND_ONE_UNMETERED).cards[0];
    expect(line?.review).toEqual({
      calls: 4,
      unmetered_calls: 1,
      rate_limited: 1,
      no_verdict: 1,
      input: 111,
      cache_read: 222,
      cache_creation: 3,
      output: 444,
      total: 780,
    });
  });

  test("a malformed token field counts as unmetered and adds 0", async () => {
    const buildReport = await loadBuild();
    const allBad = call("A-1", { ...NULLS, input_tokens: "12" });
    const oneBad = call("A-1", { input_tokens: "12" });
    const line = buildReport([row("A-1")], {}, new Map(), [allBad, oneBad]).cards[0];
    expect(line?.review).toMatchObject({ calls: 2, unmetered_calls: 2, input: 0, total: 0 });
  });

  test("a card with no events has zero sums", async () => {
    const buildReport = await loadBuild();
    const line = buildReport([row("A-1")], {}).cards[0];
    expect(line?.review).toEqual({
      calls: 0,
      unmetered_calls: 0,
      rate_limited: 0,
      no_verdict: 0,
      input: 0,
      cache_read: 0,
      cache_creation: 0,
      output: 0,
      total: 0,
    });
    expect(line?.verify).toEqual({
      attempts: 0,
      passed: 0,
      failed: 0,
      inconclusive: 0,
      duration_ms: 0,
      causes: { real: 0, flaky: 0, duplicate: 0, unknown: 0 },
    });
    expect(line?.all_tokens_total).toBe(35);
  });
});

describe("verify figures", () => {
  test("count attempts by outcome for this card only", async () => {
    const buildReport = await loadBuild();
    const events = [
      attempt("A-1", "passed", 1000),
      attempt("A-1", "failed", 2000),
      attempt("A-1", "failed", 3000),
      attempt("A-1", "inconclusive", 4000),
      attempt("B-2", "failed", 50_000),
    ];
    const line = buildReport([row("A-1")], {}, new Map(), events).cards[0];
    expect(line?.verify).toEqual({
      attempts: 4,
      passed: 1,
      failed: 2,
      inconclusive: 1,
      duration_ms: 10_000,
      causes: { real: 0, flaky: 0, duplicate: 0, unknown: 4 },
    });
  });
});

describe("all_tokens_total and tokens", () => {
  test("adds review.total to the Engineer total; null when the Engineer figure is missing", async () => {
    const buildReport = await loadBuild();
    const events = THREE_AND_ONE_UNMETERED;
    const [ok] = buildReport([row("A-1")], {}, new Map(), events).cards;
    expect(ok?.all_tokens_total).toBe(35 + 780);
    const [missing] = buildReport(
      [row("A-1", { output_tokens: null })],
      {},
      new Map(),
      events,
    ).cards;
    expect(missing?.all_tokens_total).toBeNull();
  });

  test("tokens is the same with and without review events", async () => {
    const buildReport = await loadBuild();
    const without = buildReport([row("A-1")], {}).cards[0]?.tokens;
    const withEvents = buildReport([row("A-1")], {}, new Map(), THREE_AND_ONE_UNMETERED).cards[0]
      ?.tokens;
    expect(without).toEqual({ input: 10, cache_read: 20, cache_creation: 0, output: 5, total: 35 });
    expect(withEvents).toEqual(without);
  });
});
