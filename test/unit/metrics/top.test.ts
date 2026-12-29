/** The pass rule of `devd metrics top --compare`, on the numbers of two windows. */
import { describe, expect, test } from "bun:test";
import { compareTop, type Guards, type TopValues } from "../../../src/metrics/top.ts";

const GUARDS: Guards = {
  cache_hit_rate: 0.5,
  owner_escalations: 4,
  replay_agreement: null,
  harmful_wrong: null,
  reopen_rate: null,
  stalled_cards: null,
  overdue_asks: null,
};
const BASE: TopValues = {
  throughput: 10,
  autonomy: 8,
  token_efficiency: 1000,
  speed_median: 4,
  speed_p90: 9,
  guards: GUARDS,
};
const BETTER: TopValues = {
  ...BASE,
  throughput: 12,
  autonomy: 6,
  token_efficiency: 900,
  speed_median: 3,
  speed_p90: 8,
};

describe("compareTop", () => {
  test("PASS when guards hold, none is worse and one is better", () => {
    expect(compareTop(BASE, { ...BASE, throughput: 11 }).verdict).toBe("PASS");
  });
  test("FLIP BACK when one top metric is worse", () => {
    expect(compareTop(BASE, { ...BETTER, autonomy: 9 }).verdict).toBe("FLIP BACK");
  });
  test("FLIP BACK when the speed median improves and the p90 worsens", () => {
    const c = compareTop(BASE, { ...BETTER, speed_median: 2, speed_p90: 12 });
    expect(c.verdict).toBe("FLIP BACK");
  });
  test("FLIP BACK for a positive harmful-wrong guard although all four are better", () => {
    const c = compareTop(BASE, { ...BETTER, guards: { ...GUARDS, harmful_wrong: 1 } });
    expect(c.verdict).toBe("FLIP BACK");
    expect(compareTop(BASE, { ...BETTER, guards: { ...GUARDS, harmful_wrong: 0 } }).verdict).toBe(
      "PASS",
    );
  });
  test("FLIP BACK when cache hit rate falls or owner escalations rise", () => {
    expect(
      compareTop(BASE, { ...BETTER, guards: { ...GUARDS, cache_hit_rate: 0.4 } }).verdict,
    ).toBe("FLIP BACK");
    expect(
      compareTop(BASE, { ...BETTER, guards: { ...GUARDS, owner_escalations: 5 } }).verdict,
    ).toBe("FLIP BACK");
  });
  test("a metric with no data in one window is ignored and the rest decide", () => {
    expect(compareTop({ ...BASE, token_efficiency: null }, BETTER).verdict).toBe("PASS");
    expect(
      compareTop({ ...BASE, token_efficiency: null }, { ...BETTER, throughput: 9 }).verdict,
    ).toBe("FLIP BACK");
  });
  test("FLIP BACK when no metric is comparable", () => {
    const none: TopValues = {
      ...BASE,
      throughput: null,
      autonomy: null,
      token_efficiency: null,
      speed_median: null,
      speed_p90: null,
    };
    expect(compareTop(none, BETTER).verdict).toBe("FLIP BACK");
  });
});
