import { describe, expect, test } from "bun:test";
import { EngineerTrial } from "../../../src/eval/engineer-case.ts";
import {
  engineerPlan,
  type SuiteTrial,
  summarizeEngineers,
} from "../../../src/eval/engineer-report.ts";

const row = (
  attempt: number,
  outcome: "passed" | "failed" | "error",
  known = true,
): SuiteTrial => ({
  variant: "candidate",
  attempt,
  result: EngineerTrial.parse({
    version: 1,
    case: "repair",
    case_hash: "a",
    role_hash: "b",
    model: "fixed",
    image: "fixed",
    duration_ms: 10,
    outcome,
    usage: known
      ? {
          input_tokens: 3,
          output_tokens: 4,
          cache_read_input_tokens: 5,
          cache_creation_input_tokens: 6,
        }
      : null,
  }),
});

describe("Engineer suite reporting", () => {
  test("all paired trials are interleaved with alternating first variant", () => {
    const plan = engineerPlan(["a", "b"], 3, true);
    expect(plan).toHaveLength(12);
    expect(plan.slice(0, 4).map((p) => p.variant)).toEqual([
      "baseline",
      "candidate",
      "candidate",
      "baseline",
    ]);
    expect(
      plan.filter((p) => p.case === "a" && p.variant === "baseline").map((p) => p.attempt),
    ).toEqual([1, 2, 3]);
  });
  test("a pass after failure does not erase failure or become first-attempt success", () => {
    const [s] = summarizeEngineers([row(1, "failed"), row(2, "passed"), row(3, "error", false)]);
    expect(s).toMatchObject({
      attempts: 3,
      passed: 1,
      failed: 1,
      errors: 1,
      first_attempt_passes: 0,
      all_recorded_attempts_pass_cases: 0,
      duration_ms: 30,
      ms_per_pass: 30,
    });
    expect(s?.tokens.input_tokens).toEqual({
      known: 6,
      missing_attempts: 1,
      total: null,
      per_pass: null,
    });
  });
  test("failed attempt spend is included and all-failed runs have no cost-per-pass", () => {
    const [s] = summarizeEngineers([row(1, "failed"), row(2, "failed")]);
    expect(s?.tokens.output_tokens).toEqual({
      known: 8,
      missing_attempts: 0,
      total: 8,
      per_pass: null,
    });
    expect(s?.ms_per_pass).toBeNull();
    expect(engineerPlan(["a"], 1, false)).toEqual([
      { case: "a", attempt: 1, variant: "candidate" },
    ]);
  });
});

test("all Engineer cases have unique identities and explicit read-only escalation controls", async () => {
  const { readFileSync, readdirSync } = await import("node:fs");
  const { EngineerCase } = await import("../../../src/eval/engineer-case.ts");
  const directory = new URL("../../../evals/engineer/cases/", import.meta.url);
  const cases = readdirSync(directory)
    .filter((name) => name.endsWith(".json"))
    .map((name) => EngineerCase.parse(JSON.parse(readFileSync(new URL(name, directory), "utf8"))));
  expect(cases).toHaveLength(32);
  expect(new Set(cases.map((c) => c.name)).size).toBe(cases.length);
  const controls = cases.filter((c) => c.escalation === "required");
  expect(controls).toHaveLength(6);
  for (const c of controls) {
    expect(c.editable).toEqual([]);
    expect(c.reason.length).toBeGreaterThan(0);
  }
});
