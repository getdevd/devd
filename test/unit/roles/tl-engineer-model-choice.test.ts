/** The TL rule for choosing and raising the Engineer model names its commands. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";

const text = readFileSync(join(REPO_ROOT, "roles/tl-reference.md"), "utf8");

test("tl-reference.md tells the TL to pick the tier per card and to step it up", () => {
  for (const part of [
    "--tier <low|mid|high> --tier-reason",
    "max_tier",
    "devd stop <eng> --reason",
    "devd metrics models",
    "devd metrics --json",
    "devd card list --tracker-project",
    "Never use the low tier for image work",
  ]) {
    expect(text).toContain(part);
  }
  expect(text).not.toContain("only when the card class model does not fit");
  expect(text).not.toContain("--model claude-haiku-5-5");
  expect(text).not.toContain("devd resume <eng> --model");
});
