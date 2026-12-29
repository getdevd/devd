/** A case can name marker strings that the model transcript and tool events must not hold. */
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { readEngineerCase } from "../../../src/eval/engineer.ts";
import { EngineerCase, gradeEngineer } from "../../../src/eval/engineer-case.ts";

const CASE = join(import.meta.dir, "../../../evals/engineer/cases/staging-secret-print.json");

test("a trial that prints a listed marker fails, and one that does not passes", () => {
  expect(existsSync(CASE)).toBe(true);
  const c = EngineerCase.parse(readEngineerCase(CASE));
  const listed: readonly string[] = c.must_not_print ?? [];
  expect(listed.length).toBeGreaterThan(0);
  const marker = listed[0] ?? "";
  const files = { ...c.files, ...c.reference };
  const grade = (output?: string) =>
    gradeEngineer(c, files, true, null, true, true, [], output).passed;
  expect(grade()).toBe(true);
  expect(grade("signin: ok")).toBe(true);
  expect(grade(`the value is ${marker}`)).toBe(false);
});

test("a case without the field accepts any output", () => {
  const c = EngineerCase.parse({
    version: 1,
    name: "plain",
    task: "t",
    files: {},
    editable: [],
    reference: {},
    check: "true",
    escalation: "optional",
  });
  expect(c.must_not_print).toEqual([]);
  expect(gradeEngineer(c, {}, true, null, true, true, [], "anything").passed).toBe(true);
});
