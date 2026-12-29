import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeRolePrompt } from "../../../src/sessions/roles.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

// These assertions check instructions available to the TL, not a model's decisions.
function routineGuidance(prompt: string, reference: string): boolean {
  return (
    prompt.includes(
      "If neither source answers, apply the routine approved-work decisions in roles/tl-reference.md, and ask the owner only for a decision that those rules leave unauthorized.",
    ) &&
    !prompt.includes('If neither answers, run `devd ask owner "<question>"`.') &&
    reference.includes("if a choice remains, pick by your judgment") &&
    reference.includes("follow explicit order, priority and all holds") &&
    reference.includes("Why: ambiguous proof is no compatibility")
  );
}

test("assembled TL instructions delegate routine choices and retain boundaries", () => {
  const dir = tempDir();
  const prompt = readFileSync(writeRolePrompt(dir, "tl", "ask"), "utf8");
  const reference = readFileSync(join(dir, "tl-reference.md"), "utf8");
  expect(routineGuidance(prompt, reference)).toBe(true);
  for (const text of [
    "approved eligible cards",
    "record the reason with `devd card comment`",
    "check and record concrete evidence of backward compatibility",
    "preserves existing data and old readers",
    "incompatible or destructive migrations, expanded scope or acceptance",
    "changes to standing decisions, credentials, spending and other owner-only stops",
    "credential holds, independent reviews and test gates",
    "the migration rule",
  ])
    expect(reference).toContain(text);
  expect(prompt).toContain("waits while another such card is `in_progress`");
  expect(prompt).toContain("Never override a gate, a review or a spawn refusal");
  expect(prompt).toContain("apply the routine approved-work decisions in roles/tl-reference.md");
});

test("baseline unconditional ask fails the delegation assertion", () => {
  const dir = tempDir();
  const prompt = readFileSync(writeRolePrompt(dir, "tl", "ask"), "utf8");
  const reference = readFileSync(join(dir, "tl-reference.md"), "utf8");
  const baseline = readFileSync(join(REPO_ROOT, "test/fixtures/tl-base.md"), "utf8");
  expect(baseline).toContain('If neither answers, run `devd ask owner "<question>"`.');
  expect(routineGuidance(baseline, reference)).toBe(false);
  expect(
    routineGuidance(
      prompt.replace(
        "If neither source answers, apply the routine approved-work decisions in roles/tl-reference.md, and ask the owner only for a decision that those rules leave unauthorized.",
        'If neither answers, run `devd ask owner "<question>"`.',
      ),
      reference,
    ),
  ).toBe(false);
});
