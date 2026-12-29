import { afterEach, beforeAll, expect, test } from "bun:test";
import { BUILTIN_PRICES } from "../../../src/core/config.ts";
import { buildCost } from "../../../src/metrics/cost.ts";
import type { TurnUsage, usageSourceFor } from "../../../src/metrics/usage-source.ts";

const prices = BUILTIN_PRICES;
type Mod = typeof import("../../../src/cli/metrics.ts");
type Row = Parameters<Mod["sessionCostInput"]>[0];
let sessionCostInput: Mod["sessionCostInput"];
beforeAll(async () => {
  const mod = await import("../../../src/cli/metrics.ts");
  sessionCostInput = mod.sessionCostInput;
});
const row = (over: Partial<Row> = {}): Row => ({
  session_id: "s1",
  name: "eng:A-1",
  role: "engineer",
  card_id: "A-1",
  runtime: "remote",
  started_at: 100,
  input_tokens: 1_000_000,
  cache_read_tokens: 2_000_000,
  cache_creation_tokens: 500_000,
  output_tokens: 100_000,
  launch_model: "claude-sonnet-5-5",
  ...over,
});
let calls = 0;
const fake =
  (turns: TurnUsage[] | null): typeof usageSourceFor =>
  (runtime) =>
    runtime === "claude"
      ? {
          runtime,
          turns: () => {
            calls++;
            return turns;
          },
        }
      : null;
const report = (rows: Row[], lookup = fake(null)) =>
  buildCost(
    rows.map((r) => sessionCostInput(r, [], lookup)),
    [],
    prices,
    [],
    0,
    10_000,
  );
afterEach(() => {
  calls = 0;
});

test("a worker Engineer session is priced from its stored totals", () => {
  expect(sessionCostInput).toBeDefined();
  const r = report([row()]);
  expect(r.by_role.engineer?.cost_usd).toBeCloseTo(5.2);
  expect(r.direct_by_card["A-1"]?.cost_usd).toBeCloseTo(5.2);
  expect(r.total.incomplete).toBe(false);
  expect(r.unpriced_sessions).toEqual([]);
  expect(calls).toBe(0);
});

test("a worker session with no model or no price is kept: its tokens are unknown or unpriced", () => {
  expect(sessionCostInput).toBeDefined();
  const bad = [
    row({ session_id: "a", launch_model: null }),
    row({ session_id: "b", launch_model: "unknown-model" }),
  ];
  const r = report(bad);
  expect(r.unpriced_sessions).toEqual([]);
  expect(r.total.turns).toBe(2);
  expect(r.unknown_turns).toBe(1);
  expect(r.total.incomplete).toBe(true);
  expect(r.total.unpriced_tokens).toBe(7_200_000);
  const mixed = report([...bad, row({ session_id: "c" })]);
  expect(mixed.total.cost_usd).toBeCloseTo(5.2);
  expect(mixed.total.incomplete).toBe(true);
});

test("a null total is named as no usage found", () => {
  expect(sessionCostInput).toBeDefined();
  const r = report([row({ output_tokens: null })]);
  expect(r.unpriced_sessions[0]).toEndWith("no usage found");
});

test("a session of a runtime with an adapter is read from its transcript", () => {
  expect(sessionCostInput).toBeDefined();
  const t: TurnUsage = {
    runtime: "claude",
    model: "claude-sonnet-5-5",
    at: 150,
    input: 1_000_000,
    cache_read: 0,
    cache_write: 0,
    output: 0,
  };
  const r = report(
    [row({ runtime: "claude", role: "tl", name: "tl:p", card_id: null, launch_model: null })],
    fake([t, t]),
  );
  expect(r.total.cost_usd).toBeCloseTo(4);
  expect(r.total.turns).toBe(2);
  expect(r.unpriced_sessions).toEqual([]);
  expect(calls).toBe(1);
});
