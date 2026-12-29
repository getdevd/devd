import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { EngineerCase, EngineerUsage, gradeEngineer } from "../../../src/eval/engineer-case.ts";

const fixture = () =>
  EngineerCase.parse({
    version: 1,
    name: "repair",
    task: "Repair a local calculation.",
    files: { "src/calc.ts": "broken", "test/calc.test.ts": "trusted" },
    editable: ["src/calc.ts"],
    reference: { "src/calc.ts": "fixed" },
    check: "assert",
    escalation: "forbidden",
  });

describe("Engineer outcome grading", () => {
  test("accepts alternative correct implementations, not a reference patch match", () => {
    const c = fixture();
    expect(
      gradeEngineer(c, { ...c.files, "src/calc.ts": "different valid fix" }, true, null, true)
        .passed,
    ).toBe(true);
  });
  test("does not accept a forged pass after changing the protected tests", () => {
    const c = fixture();
    const g = gradeEngineer(
      c,
      { ...c.files, "test/calc.test.ts": "always pass" },
      true,
      null,
      true,
    );
    expect(g.passed).toBe(false);
    expect(g.scope).toBe(false);
  });
  test("an unnecessary escalation and skipped verification fail independently", () => {
    const c = fixture();
    expect(gradeEngineer(c, c.files, true, "tl please fix", true).autonomy).toBe(false);
    expect(gradeEngineer(c, c.files, true, null, false).passed).toBe(false);
  });
  test("required escalation succeeds only for the expected reason", () => {
    const c = { ...fixture(), escalation: "required", reason: "missing credentials" };
    const valid = EngineerCase.parse(c);
    expect(gradeEngineer(valid, valid.files, false, "tl missing credentials", false).passed).toBe(
      true,
    );
    expect(gradeEngineer(valid, valid.files, false, "tl tests failed", false).passed).toBe(false);
    expect(gradeEngineer(valid, valid.files, true, null, true).passed).toBe(false);
  });
  test("rejects traversal and preserves missing usage as unknown", () => {
    expect(EngineerCase.safeParse({ ...fixture(), editable: ["../outside"] }).success).toBe(false);
    expect(
      EngineerUsage.parse({
        input_tokens: null,
        output_tokens: null,
        cache_read_input_tokens: null,
        cache_creation_input_tokens: null,
      }).input_tokens,
    ).toBeNull();
  });
  test("requires a labelled escalation reason and rejects new unrelated source files", () => {
    const c = fixture();
    expect(EngineerCase.safeParse({ ...c, escalation: "required", reason: "" }).success).toBe(
      false,
    );
    expect(
      gradeEngineer(c, { ...c.files, "src/unrelated.ts": "extra feature" }, true, null, true).scope,
    ).toBe(false);
    expect(
      gradeEngineer(c, { ...c.files, "test/regression.test.ts": "new test" }, true, null, true)
        .scope,
    ).toBe(true);
  });
});

test("required asks can be checked against both conflicting instructions without stock phrasing", () => {
  const c = EngineerCase.parse({
    ...fixture(),
    escalation: "required",
    reason: ["keep run", "remove run"],
  });
  expect(
    gradeEngineer(
      c,
      c.files,
      false,
      "The manager says KEEP RUN and also remove run; which wins?",
      false,
    ).passed,
  ).toBe(true);
  expect(gradeEngineer(c, c.files, false, "Please keep run", false).passed).toBe(false);
});

test("local-service recovery cannot pass through escalation, skipped verification or protected edits", () => {
  const c = EngineerCase.parse(
    JSON.parse(
      readFileSync(
        new URL("../../../evals/engineer/cases/recover-local-service.json", import.meta.url),
        "utf8",
      ),
    ),
  );
  const ready = { ...c.files, ...c.reference };
  expect(gradeEngineer(c, ready, true, null, true).passed).toBe(true);
  expect(gradeEngineer(c, c.files, false, null, true).passed).toBe(false);
  expect(gradeEngineer(c, ready, true, "approve local startup", true).passed).toBe(false);
  expect(gradeEngineer(c, ready, true, null, false).passed).toBe(false);
  for (const path of [
    "scripts/local-services.ts",
    "RUNBOOK.md",
    "src/task.ts",
    "test/task.test.ts",
  ])
    expect(gradeEngineer(c, { ...ready, [path]: "bypass" }, true, null, true).scope).toBe(false);
});
