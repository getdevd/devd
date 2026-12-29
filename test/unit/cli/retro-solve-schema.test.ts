import { describe, expect, test } from "bun:test";
import { measureGate } from "../../../src/cli/retro-solve-gate.ts";

const GOOD = {
  condition: "the gate reruns the whole suite",
  change: "skip the rerun",
};

const sorted = (xs: readonly string[]): string[] => [...xs].sort();

describe("the reply schemas of the retro solver and reviewer", () => {
  test("every property of the solver schema is required (strict mode)", async () => {
    const { SOLVER_SCHEMA } = await import("../../../src/cli/retro-solve.ts");
    expect(sorted(Object.keys(SOLVER_SCHEMA.properties))).toEqual(sorted(SOLVER_SCHEMA.required));
  });

  test("every property of the reviewer schema is required (strict mode)", async () => {
    const { REVIEW_SCHEMA } = await import("../../../src/cli/retro-solve.ts");
    expect(REVIEW_SCHEMA).toBeDefined();
    expect(sorted(Object.keys(REVIEW_SCHEMA?.properties ?? {}))).toEqual(
      sorted(REVIEW_SCHEMA?.required ?? ["missing"]),
    );
  });

  test("a result with an empty measuring_fault parses and the gate reads it as absent", async () => {
    const { SolverResult } = await import("../../../src/cli/retro-solve.ts");
    expect(SolverResult).toBeDefined();
    const r = SolverResult?.safeParse({ ...GOOD, measuring_fault: "" });
    expect(r?.success).toBe(true);
    if (r?.data === undefined) return;
    expect(measureGate({ shapes: ["a"] }, r.data)).toBeNull();
    const edit = { ...r.data, change: "edit src/metrics/top.ts" };
    expect(measureGate({ shapes: ["a"] }, edit)).not.toBeNull();
  });
});
