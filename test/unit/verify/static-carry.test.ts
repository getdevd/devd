import { describe, expect, test } from "bun:test";
import type { CarryFacts } from "../../../src/verify/carry.ts";

// Loaded inside the tests, so a base without the code fails by assertion.
const lib = await import("../../../src/verify/carry.ts").catch(() => null);

const HEAD = "a".repeat(40);
const GOOD: CarryFacts = {
  carriedFrom: HEAD,
  samePatch: true,
  overlap: false,
  testsPassedAtSource: true,
  reviewPassedAtSource: false,
  fullPassedAtSource: false,
  branchFiles: ["a.tf", "t/test_a.py"],
  baseFiles: ["sdk/x.py"],
};
const plan = (facts: CarryFacts, buildOnly?: boolean) => {
  expect(lib?.planStaticCarry).toBeDefined();
  return lib?.planStaticCarry?.(facts, buildOnly) ?? null;
};

describe("planStaticCarry", () => {
  test("a same patch with no shared file carries stage 1 from the earlier head", () => {
    const line = plan(GOOD);
    expect(line?.step).toBe("static");
    expect(line?.carriedFrom).toBe(HEAD);
    expect(line?.reason).toContain("A (branch): a.tf, t/test_a.py");
    expect(line?.reason).toContain("B (master): sdk/x.py");
  });

  test("a shared file gives no carry", () => {
    expect(plan({ ...GOOD, baseFiles: ["a.tf"] })).toBeNull();
  });

  test("a different patch, a failed earlier stage 1 or no source head gives no carry", () => {
    expect(plan({ ...GOOD, samePatch: false })).toBeNull();
    expect(plan({ ...GOOD, testsPassedAtSource: false })).toBeNull();
    expect(plan({ ...GOOD, carriedFrom: null })).toBeNull();
  });

  test("a file of the fix check counts as the card's, even outside its diff", () => {
    const facts = { ...GOOD, fixCheckFiles: ["t/test_b.py"], baseFiles: ["t/test_b.py"] };
    expect(plan(facts)).toBeNull();
  });

  test("a build-only repo gets no carry", () => {
    expect(plan(GOOD, true)).toBeNull();
  });
});
