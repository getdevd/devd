import { describe, expect, test } from "bun:test";
import { NO_REAL_RUN_FINDING } from "../../../src/cli/review-spec-slow.ts";
import type { CriterionRecord } from "../../../src/core/card-criteria.ts";
import { fitFinding } from "../../../src/pmv/phase-table.ts";

const base: CriterionRecord = {
  n: 1,
  kind: "pre-merge",
  actor: "verifier",
  host: "hq",
  repo: "devd",
  tools: [],
  run: ["bun test x"],
  output: "~/out.txt",
  assert: "it works",
};

describe("the no-real-run finding", () => {
  test("it names the pre-merge kind and the verifier actor, not the Engineer", () => {
    expect(NO_REAL_RUN_FINDING).toContain("`kind: pre-merge`");
    expect(NO_REAL_RUN_FINDING).toContain("`actor: verifier`");
    expect(NO_REAL_RUN_FINDING).not.toContain("Engineer");
  });
  test("the criterion it describes has no phase finding", () => {
    expect(fitFinding(base)).toBeNull();
  });
  test("the same criterion with a person has one", () => {
    expect(fitFinding({ ...base, actor: "person" })).not.toBeNull();
  });
});
