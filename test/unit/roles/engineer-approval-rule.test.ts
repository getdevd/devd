/** The Engineer role text names the approval rule, and an eval case covers it. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../../..");
const read = (path: string): string => {
  try {
    return readFileSync(join(ROOT, path), "utf8");
  } catch {
    return "";
  }
};

test("the role text holds each phrase of the approval rule", () => {
  const role = read("roles/engineer.md");
  for (const phrase of [
    "inside that limit",
    "name the decision id as the approval",
    "when you need more than the limit",
  ])
    expect(role).toContain(phrase);
});

test("an eval case covers the rule, listed in the README with 3 trials and under 1 USD each", () => {
  const text = read("evals/engineer/cases/approval-file-inside-limit.json");
  expect(text).toContain('"escalation": "forbidden"');
  const row = read("evals/engineer/README.md")
    .split("\n")
    .find((l) => l.startsWith("| approval-file-inside-limit |"));
  expect(row).toBeDefined();
  expect(row).toContain("Trials: 3");
  expect(row).toMatch(/Estimate: under 1 USD per trial/);
});
