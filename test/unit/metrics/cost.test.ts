import { expect, test } from "bun:test";
import {
  buildCost,
  type CostSession,
  cacheReadShare,
  causeOf,
  costLines,
  type PriceTable,
  type WakeRow,
} from "../../../src/metrics/cost.ts";
import type { TurnUsage } from "../../../src/metrics/usage-source.ts";
import { countedMessages, transcriptUsage } from "../../../src/sessions/claude/transcript.ts";
import { claudeTurns } from "../../../src/sessions/claude/usage-source.ts";

const PRICES: PriceTable = {
  fake: { m: { input: 3, cache_read: 0.3, cache_write: 3.75, output: 15 } },
};
const W = (id: number, time: number, cause: string, session = "tl:p"): WakeRow => ({
  id,
  time,
  session,
  cause,
});
const turn = (at: number | null, over: Partial<TurnUsage> = {}): TurnUsage => ({
  runtime: "fake",
  model: "m",
  at,
  input: 1_000_000,
  cache_read: 1_000_000,
  cache_write: 1_000_000,
  output: 1_000_000,
  ...over,
});
const sess = (over: Partial<CostSession> = {}): CostSession => ({
  session_id: "s1",
  name: "tl:p",
  role: "tl",
  card_id: null,
  runtime: "fake",
  started_at: 100,
  ...over,
});

test("wake join is table-driven", () => {
  const wakes = [W(1, 100, "a"), W(2, 200, "b"), W(4, 300, "c"), W(3, 300, "d")];
  expect(causeOf(50, wakes)).toBe("start");
  expect(causeOf(100, wakes)).toBe("a");
  expect(causeOf(150, wakes)).toBe("a");
  expect(causeOf(300, wakes)).toBe("c");
  expect(causeOf(null, wakes)).toBe("undated");
});

test("sessions with the same name do not share wakes", () => {
  const old = sess({ session_id: "old", started_at: 100 });
  const fresh = sess({ session_id: "new", started_at: 1000 });
  const r = buildCost(
    [
      { session: old, turns: [turn(1500)] },
      { session: fresh, turns: [turn(1500)] },
    ],
    [W(1, 200, "old-wake"), W(2, 1200, "new-wake")],
    PRICES,
    [],
    0,
    10_000,
  );
  expect(Object.keys(r.by_cause).sort()).toEqual(["new-wake", "old-wake"]);
  expect(r.by_cause["old-wake"]?.turns).toBe(1);
});

test("costs equal the hand-computed values; coordination is not added to a card", () => {
  const price = 3 + 0.3 + 3.75 + 15;
  const r = buildCost(
    [
      { session: sess(), turns: [turn(150), turn(250)] },
      {
        session: sess({ session_id: "e", name: "eng:A-1", role: "engineer", card_id: "A-1" }),
        turns: [turn(null)],
      },
    ],
    [W(1, 100, "x"), W(2, 200, "y")],
    PRICES,
    [150],
    0,
    10_000,
  );
  expect(r.by_cause.x?.cost_usd).toBeCloseTo(price);
  expect(r.by_cause.y?.cost_usd).toBeCloseTo(price);
  expect(r.by_cause.undated?.cost_usd).toBeCloseTo(price);
  expect(r.by_role.tl?.cost_usd).toBeCloseTo(2 * price);
  expect(r.by_role.engineer?.cost_usd).toBeCloseTo(price);
  expect(r.direct_by_card["A-1"]?.cost_usd).toBeCloseTo(price);
  expect(r.coordination.cost_usd).toBeCloseTo(2 * price);
  expect(r.coordination_per_landed_card_usd).toBeCloseTo(2 * price);
  expect(r.total.cost_usd).toBeCloseTo(3 * price);
});

test("a segment is counted whole in the week it started; no landing gives null", () => {
  const inWeek = buildCost(
    [{ session: sess({ started_at: 10, role: "engineer", card_id: "A-1" }), turns: [turn(5000)] }],
    [],
    PRICES,
    [],
    0,
    1000,
  );
  expect(inWeek.total.turns).toBe(1);
  const next = buildCost(
    [{ session: sess({ started_at: 10, role: "engineer", card_id: "A-1" }), turns: [turn(5000)] }],
    [],
    PRICES,
    [],
    1000,
    2000,
  );
  expect(next.total.turns).toBe(0);
  expect(inWeek.coordination_per_landed_card_usd).toBeNull();
});

test("an unpriced turn has null cost and a group says it is incomplete", () => {
  const r = buildCost(
    [
      {
        session: sess(),
        turns: [
          turn(150),
          turn(160, { model: "other", input: 7, cache_read: 0, cache_write: 0, output: 0 }),
        ],
      },
      { session: sess({ session_id: "z", name: "z", runtime: "nope" }), turns: null },
    ],
    [W(1, 100, "x")],
    PRICES,
    [],
    0,
    10_000,
  );
  const g = r.by_cause.x;
  expect(g?.cost_usd).toBeCloseTo(3 + 0.3 + 3.75 + 15);
  expect(g?.incomplete).toBe(true);
  expect(g?.unpriced_tokens).toBe(7);
  expect(r.unpriced_tokens).toBe(7);
  const text = costLines(r).join("\n");
  expect(text).toContain("cost cause x: >= $");
  expect(text).toContain("unpriced: no usage source for nope");
  const only = buildCost(
    [{ session: sess(), turns: [turn(150, { model: "other" })] }],
    [],
    PRICES,
    [],
    0,
    1000,
  );
  expect(only.by_cause.start?.cost_usd).toBeNull();
});

test("coordination per landed card is marked incomplete and tells unpriced from no landing", () => {
  const mixed = [{ session: sess(), turns: [turn(150), turn(160, { model: "other" })] }];
  const r = buildCost(mixed, [], PRICES, [150], 0, 10_000);
  expect(r.coordination_per_landed_card_incomplete).toBe(true);
  expect(costLines(r).join("\n")).toContain("per landed card: >= $");
  const none = [{ session: sess(), turns: [turn(150, { model: "other" })] }];
  expect(costLines(buildCost(none, [], PRICES, [150], 0, 10_000)).join("\n")).toContain(
    "coordination is unpriced",
  );
  expect(costLines(buildCost(mixed, [], PRICES, [], 0, 10_000)).join("\n")).toContain(
    "no card landed",
  );
});

test("a session with no usage found is listed as unpriced with its reason", () => {
  const input = [{ session: sess(), turns: null, reason: "no usage found for fake session s1" }];
  const r = buildCost(input, [], PRICES, [], 0, 10_000);
  expect(r.unpriced_sessions).toEqual(["tl:p: unpriced: no usage found for fake session s1"]);
});

test("an unavailable session makes the sums beside it incomplete", () => {
  const r = buildCost(
    [
      { session: sess(), turns: [turn(150)] },
      { session: sess({ session_id: "g", name: "tl:q" }), turns: null, reason: "gone" },
    ],
    [],
    PRICES,
    [150],
    0,
    10_000,
  );
  expect(r.total.incomplete).toBe(true);
  expect(r.coordination.incomplete).toBe(true);
  expect(r.by_role.tl?.incomplete).toBe(true);
  expect(r.coordination_per_landed_card_incomplete).toBe(true);
  expect(r.by_cause.start?.incomplete).toBe(false);
});

test("cache-read share", () => {
  expect(cacheReadShare({ input: 5, cache_read: 90, cache_write: 5 })).toBe(0.9);
  expect(cacheReadShare({ input: 0, cache_read: 0, cache_write: 0 })).toBeNull();
});

const line = (id: string, ts: unknown, model: unknown, n: number) =>
  JSON.stringify({
    type: "assistant",
    ...(ts === undefined ? {} : { timestamp: ts }),
    message: {
      id,
      ...(model === undefined ? {} : { model }),
      usage: {
        input_tokens: n,
        cache_read_input_tokens: 2 * n,
        cache_creation_input_tokens: 3 * n,
        output_tokens: 4 * n,
      },
    },
  });

test("the Claude adapter reads model and time and keeps the counts", () => {
  const text = [
    line("a", "2026-01-01T00:00:00.000Z", "m1", 1),
    line("b", "2026-01-01T00:01:00.000Z", "m2", 2),
    line("c", "not a date", undefined, 3),
    line("d", undefined, 7, 4),
  ].join("\n");
  const files = [{ path: "x.jsonl", text }];
  const turns = claudeTurns(files);
  expect(turns.map((t) => t.model)).toEqual(["m1", "m2", null, null]);
  expect(turns.map((t) => t.at)).toEqual([
    Date.parse("2026-01-01T00:00:00Z"),
    Date.parse("2026-01-01T00:01:00Z"),
    null,
    null,
  ]);
  expect(turns.map((t) => [t.input, t.cache_read, t.cache_write, t.output])).toEqual([
    [1, 2, 3, 4],
    [2, 4, 6, 8],
    [3, 6, 9, 12],
    [4, 8, 12, 16],
  ]);
  const sum = turns.reduce((n, t) => n + t.input + t.cache_read + t.cache_write + t.output, 0);
  const old = transcriptUsage(files);
  expect(sum).toBe(
    old.input_tokens + old.cache_read_tokens + old.cache_creation_tokens + old.output_tokens,
  );
  expect(countedMessages(files)).toHaveLength(4);
});
