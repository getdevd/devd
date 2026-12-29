import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeRolePrompt } from "../../../src/sessions/roles.ts";
import { tempDir } from "../../helpers/tmp.ts";

function tlText(): string {
  const dir = tempDir();
  const prompt = readFileSync(writeRolePrompt(dir, "tl", "ask"), "utf8");
  return prompt + readFileSync(join(dir, "tl-reference.md"), "utf8");
}

const CLAIM_CHECK =
  "Before a card goes to review, check each claim in it about existing behavior against source and tests, and reconcile contradictory wording first.";
const PINNED =
  "When a fix needs updated assertions in existing tests that pin the changed text, ask for a scope edit through the normal card edit and spec review; a change of behavior or acceptance needs approval.";
const NO_REVERT = "- Never revert a concrete fix only to keep a file count; ask for a scope edit.";

test("TL text says to check card claims against source and tests before review", () => {
  expect(tlText()).toContain(CLAIM_CHECK);
});

test("TL text routes pinned-assertion updates through scope edit and spec review", () => {
  expect(tlText()).toContain(PINNED);
});

test("TL text bars a revert only inside its hard limit", () => {
  expect(tlText()).toContain(NO_REVERT);
});

test("TL text never tells the TL to revert a fix to keep a file count", () => {
  // Remove the one allowed prohibition, then no sentence may pair revert with file count.
  const rest = tlText().replace(PINNED, "").replace(NO_REVERT, "");
  const bad = rest.split(/(?<=\.)\s+/).filter((s) => /revert/i.test(s) && /file count/i.test(s));
  expect(bad).toEqual([]);
});
