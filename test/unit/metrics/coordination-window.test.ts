import { expect, test } from "bun:test";
import { buildCost, type CostSession, type PriceTable } from "../../../src/metrics/cost.ts";
import { attribute, inWindow } from "../../../src/metrics/usage.ts";
import type { TurnUsage } from "../../../src/metrics/usage-source.ts";

const PRICES: PriceTable = {
  fake: { m: { input: 3, cache_read: 0.3, cache_write: 3.75, output: 15 } },
};
const START = 1_000_000;
const END = 2_000_000;
// 3 turns before, 5 inside, 2 after; the in-window turns differ in size.
const times = [
  100, 200, 300, 1_000_000, 1_100_000, 1_200_000, 1_300_000, 1_999_999, 2_000_000, 2_500_000,
];
const turns: TurnUsage[] = times.map((at, i) => ({
  runtime: "fake",
  model: "m",
  at,
  input: 1_000_000 * (i + 1),
  cache_read: 1000 * (i + 1),
  cache_write: 10 * (i + 1),
  output: i + 1,
}));
const inside = turns.slice(3, 8);
const sum = (t: readonly TurnUsage[]) =>
  t.reduce((n, x) => n + x.input + x.cache_read + x.cache_write + x.output, 0);
const usd = (t: readonly TurnUsage[]) =>
  t.reduce(
    (n, x) => n + (x.input * 3 + x.cache_read * 0.3 + x.cache_write * 3.75 + x.output * 15) / 1e6,
    0,
  );

for (const role of ["em", "tl"]) {
  test(`a running ${role} session counts only the turns inside the window`, async () => {
    const session: CostSession = {
      session_id: "s1",
      name: `${role}:p`,
      role,
      card_id: null,
      runtime: "fake",
      started_at: 50,
    };
    // The base has no `turnSegments`: load it inside the test so it fails by assertion.
    const mod = await import("../../../src/metrics/usage.ts");
    expect(mod.turnSegments).toBeDefined();
    const seg = inWindow(mod.turnSegments(session, turns), START, END);
    expect(attribute(seg).coordination).toBe(sum(inside));
    const cost = buildCost([{ session, turns }], [], PRICES, [], START, END);
    const row = cost.by_role[role];
    expect(row?.turns).toBe(5);
    expect(row?.cost_usd).toBeCloseTo(usd(inside), 9);
    expect(cost.coordination.turns).toBe(5);
  });
}
