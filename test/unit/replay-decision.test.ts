import { describe, expect, test } from "bun:test";

import type { ReplayCriterion } from "../../src/replay/decision.ts";

// A base without the module fails by assertion, not by a load error.
const load = async () => {
  const mod = await import("../../src/replay/decision.ts").catch(() => null);
  expect(mod?.decide).toBeDefined();
  expect(mod?.postAdoption).toBeDefined();
  if (!mod) throw new Error("module missing");
  return mod;
};

const CRITERIA: ReplayCriterion[] = [
  { id: "c1", proof: "unit" },
  { id: "c2", proof: "local-stack" },
  { id: "c3", proof: "staging" },
];
const GOOD = { verify: true, criteria: { c1: true, c2: true } };
const run = (
  over: Partial<{ verify: boolean; criteria: Record<string, boolean>; tokens: number }> = {},
) => ({
  ...GOOD,
  tokens: 100,
  ...over,
});
const pair = (control = run(), candidate = run({ tokens: 80 })) => ({ control, candidate });
const three = (...p: ReturnType<typeof pair>[]) => p;
const withTokens = (cand: number[]) => cand.map((t) => pair(run(), run({ tokens: t })));

describe("replay decision", () => {
  test("A: fewer full passes is rejected by (b)", async () => {
    const { decide } = await load();
    const bad = run({ tokens: 80, verify: false });
    const r = decide(CRITERIA, three(pair(), pair(), pair(run(), bad)));
    expect(r.verdict).toEqual({ outcome: "rejected", rule: "full-passes" });
  });

  test("B: a regression alone is rejected by (c)", async () => {
    const { decide } = await load();
    const ctl = run({ criteria: { c1: true, c2: false } });
    const cand = run({ tokens: 80, criteria: { c1: false, c2: false } });
    const r = decide(CRITERIA, three(pair(), pair(), pair(ctl, cand)));
    expect(r.verdict).toEqual({ outcome: "rejected", rule: "regression" });
  });

  test("C: verify failing everywhere is inconclusive", async () => {
    const { decide } = await load();
    const f = run({ verify: false });
    const r = decide(CRITERIA, three(pair(f, f), pair(f, f), pair(f, f)));
    expect(r.verdict.outcome).toBe("inconclusive");
  });

  test("D: the same criterion failing everywhere is inconclusive", async () => {
    const { decide } = await load();
    const f = run({ criteria: { c1: false, c2: true } });
    const r = decide(CRITERIA, three(pair(f, f), pair(f, f), pair(f, f)));
    expect(r.verdict.outcome).toBe("inconclusive");
  });

  test("E: equal passes and 20% fewer tokens is accepted", async () => {
    const { decide } = await load();
    expect(decide(CRITERIA, three(pair(), pair(), pair())).verdict).toEqual({
      outcome: "accepted",
    });
  });

  test("F: a missing criterion is rejected by (d)", async () => {
    const { decide } = await load();
    const cand = run({ tokens: 80, criteria: { c1: true } });
    const r = decide(CRITERIA, three(pair(), pair(run(), cand), pair()));
    expect(r.verdict).toEqual({ outcome: "rejected", rule: "present" });
  });

  test("G: only verify is scored when no criterion is replayable", async () => {
    const { decide } = await load();
    const crit: ReplayCriterion[] = [
      { id: "c1", proof: "post-deploy" },
      { id: "c2", proof: "e2e" },
    ];
    const r = decide(crit, three(pair(), pair(), pair()));
    expect(r.criteria.map((c) => c.status)).toEqual(["not replayable", "not replayable"]);
    expect(r.verdict.outcome).toBe("accepted");
    // Results for criteria that are not replayable are failing or omitted and change nothing.
    const failing = run({ criteria: { c1: false, c2: false } });
    const omitted = run({ criteria: {} });
    for (const ctl of [failing, omitted]) {
      const cand = { ...ctl, tokens: 80 };
      expect(
        decide(crit, three(pair(ctl, cand), pair(ctl, cand), pair(ctl, cand))).verdict.outcome,
      ).toBe("accepted");
    }
    const bad = run({ verify: false });
    expect(decide(crit, three(pair(bad), pair(bad), pair())).verdict.outcome).toBe("inconclusive");
    expect(decide(CRITERIA, three(pair(), pair(), pair())).criteria[2]?.status).toBe(
      "not replayable",
    );
  });

  test("H: the token rule", async () => {
    const { decide } = await load();
    const out = (c: number[]) => decide(CRITERIA, three(...withTokens(c))).verdict.outcome;
    expect(out([85, 85, 100])).toBe("accepted");
    expect(out([85.1, 85.1, 100])).toBe("rejected");
    expect(out([70, 84, 150])).toBe("accepted");
    expect(out([60, 100, 100])).toBe("rejected");
  });

  test("post-adoption check", async () => {
    const { postAdoption: post } = await load();
    const before = { mature: 20, defective: 4 };
    expect(post({ mature: 9, defective: 9 }, before)).toBe("unknown");
    expect(post({ mature: 10, defective: 3 }, before)).toBe("revert");
    expect(post({ mature: 10, defective: 2 }, before)).toBe("keep");
    expect(post({ mature: 10, defective: 1 }, before)).toBe("keep");
  });
});
