import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";

/** The bullet of the reference that holds the out-of-scope remedy rule, in one line. */
function rule(): string {
  const text = readFileSync(join(REPO_ROOT, "roles", "tl-reference.md"), "utf8");
  const line = text
    .split("\n")
    .find((l) => l.startsWith("- When a valid review finding needs a remedy"));
  expect(line).toBeDefined();
  return line ?? "";
}

test("the rule routes an out-of-scope remedy to a scope line, in order, and never to a weaker criterion", () => {
  const line = rule();
  expect(line).toContain(
    "When a valid review finding needs a remedy outside the card's file scope, add a Decided scope line through a card edit, run a spec review, then run `devd review raise-cap <card>` or `devd review spec-decide <card> --choice scope`;",
  );
  expect(line).toContain("Keep every criterion at full strength");
  expect(line).toContain(
    "update the persisted acceptance and Decided text and pass a spec review before the Engineer resumes when a manager answer changes the permitted evidence or testing",
  );
  expect(line).toContain("Why: a message alone leaves the card text and the reviewer apart");
});

test("the rule still allows an in-scope remedy without a scope line", () => {
  const line = rule();
  expect(line).toContain("a remedy inside the file scope needs no scope line");
  // The rule holds no sentence that forbids an in-scope remedy.
  expect(line).not.toMatch(/never|must not|do not/i);
});
