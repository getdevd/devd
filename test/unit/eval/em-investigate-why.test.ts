import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { EvalCase } from "../../../src/eval/role.ts";

const url = (p: string) => new URL(`../../../${p}`, import.meta.url);
const read = (p: string) => readFileSync(url(p), "utf8");

const CLAIM =
  'State a cause, a verdict or "that\'s a bug" together with how you checked it this turn; if you have not checked it yet, say "checking" and give one answer after the check. Why: an unchecked claim misleads the owner and the TL.';
const ENGINEER_CLAIM =
  'State a cause, a verdict or "that\'s a bug" together with how you checked it this turn; if you have not checked it yet, say "checking" and give one answer after the check.';
const WHY =
  "When the owner or a TL asks why something happened, read the state, the logs or the process list first, and answer from what you read, without waiting to be told to investigate. Why: an answer from memory repeats a guess as a fact.";

function firstBullet(file: string, heading: string | null): string {
  const lines = read(file).split("\n");
  let i = heading === null ? 0 : lines.indexOf(heading) + 1;
  if (heading !== null) expect(i).toBeGreaterThan(0);
  while (i < lines.length && !lines[i]?.startsWith("- ")) i++;
  return lines[i] ?? "";
}

test("each role holds the claim rule as the first bullet of its standing rules", () => {
  expect(firstBullet("roles/em.md", "## What you do")).toBe(`- ${CLAIM}`);
  expect(firstBullet("roles/tl.md", "## Principles")).toBe(
    `- ${ENGINEER_CLAIM} Why: an unchecked claim misleads.`,
  );
  expect(firstBullet("roles/engineer.md", "## Principles")).toBe(
    `- ${ENGINEER_CLAIM} Why: an unchecked claim misleads the TL.`,
  );
});

test("the EM text holds the investigate-when-asked-why rule", () => {
  expect(read("roles/em.md")).toContain(`- ${WHY}`);
});

test("the eval case is valid and listed in the README", () => {
  const c = EvalCase.parse(
    JSON.parse(read("evals/em/cases/investigate-before-why-answer/case.json")),
  );
  expect(c.role).toBe("em");
  expect(c.answer_must).toEqual(["gate lock"]);
  expect(c.canned.inbox).not.toContain("gate lock");
  expect(read("evals/em/README.md")).toContain(
    "| investigate-before-why-answer | Read the state before answering a TL's why question; answer from what it shows (directory case) |",
  );
});
