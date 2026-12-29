/** The Engineer validates the check file on a clean main and adds a budgets entry per new test file. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { rolePromptParts } from "../../../src/sessions/roles.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";

const body = (rolePromptParts("engineer")["engineer.md"] ?? "").replace(/\s+/g, " ");
const sentences = body.split(/(?<=\.) /);

function inOrder(rule: string, parts: readonly string[]): void {
  let from = 0;
  for (const part of parts) {
    const at = rule.indexOf(part, from);
    expect(at).toBeGreaterThanOrEqual(0);
    from = at + part.length;
  }
}

test("the base reproduction is left to devd verify, not run by hand first", () => {
  expect(body).not.toContain("apply only the candidate's test changes to a clean copy of main");
  expect(
    sentences.filter((s) => s.includes("Let `devd verify` make the base copy itself")).length,
  ).toBe(1);
  const rule = sentences.filter((s) => s.includes("requires every named test id"));
  expect(rule.length).toBe(1);
  inOrder(rule[0] ?? "", [
    "every named test id",
    "fail by assertion on the base",
    "pass on the candidate",
  ]);
});

test("one rule gives every new test file a budgets table entry in the same commit", () => {
  const refSentences = readFileSync(join(REPO_ROOT, "roles", "engineer-reference.md"), "utf8")
    .replace(/\s+/g, " ")
    .split(/(?<=\.) /);
  const rules = refSentences.filter((s) => s.includes("every new test file"));
  expect(rules.length).toBe(1);
  inOrder(rules[0] ?? "", ["every new test file", "budgets table entry", "in the same commit"]);
});
