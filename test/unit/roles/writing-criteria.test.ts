/** The TL reference and EM role texts carry the five rules for writing a card criterion. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeRolePrompt } from "../../../src/sessions/roles.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

const RULE_3 =
  "Keep a check that requires a release or installed released version as [post-deploy] or [e2e], and configure its required pmv_environment. Do not retag that observation [pre-merge] or use [live].";

const EM_RULES: string[] = [
  "A criterion tagged [post-merge], [post-deploy] or [e2e] is checked after landing by a verifier session that devd starts in the card's slot. It may read and write the landed environment with the staging secrets. A [unit] or [pre-merge] criterion is proved by the Engineer before the merge.",
  "A criterion that needs a worker, a live agent, a cloud machine or more than 2 minutes of runs before merge is tagged [pre-merge]. Its note in the commit body gives the command and the file where its output is kept.",
  RULE_3,
  'Do not write "N runs in a row" or "median of 3" as a [unit] criterion.',
  'Do not refer to "the original criteria". Write each criterion out.',
];

const TL_RULE_3 =
  "Keep a check that requires a release or an installed released version as [post-deploy] or [e2e], and configure its required pmv_environment.";

/** The TL reference holds each rule as a numbered step with its reason; the original criteria rule is a Hard limit. */
const TL_RULES: string[] = [
  "1. A criterion tagged [post-merge], [post-deploy] or [e2e] is checked after landing by a verifier session that devd starts in the card's slot, and it may read and write the landed environment with the staging secrets; a [unit] or [pre-merge] criterion is proved by the Engineer before the merge. Why:",
  "2. Tag a criterion that needs a worker, a live agent, a cloud machine or more than 2 minutes of runs before merge [pre-merge], and give its command and output file in the commit body. Why:",
  `3. ${TL_RULE_3} Why:`,
  '4. Put a repeated-run check ("N runs in a row", "median of 3") in a [pre-merge] criterion. Why:',
  "5. Write each criterion out in full. Why:",
];

/** The text under `## Writing criteria`, up to the next heading. */
function section(text: string): string {
  const m = /^## Writing criteria\n([\s\S]*?)(?=^#{1,6} |(?![\s\S]))/m.exec(text);
  return m?.[1] ?? "";
}

/** Names the rules the section lacks. */
function missing(text: string, rules: string[]): string[] {
  const body = section(text);
  return rules.filter((r) => !body.includes(r));
}

const FILES = ["roles/tl-reference.md", "roles/em-reference.md"];

describe.each(FILES)("%s Writing criteria", (file) => {
  const text = readFileSync(join(REPO_ROOT, file), "utf8");
  const RULES = file.includes("tl-") ? TL_RULES : EM_RULES;

  test("holds the five rules", () => {
    expect(missing(text, RULES)).toEqual([]);
  });

  test.each(RULES.map((r, i): [number, string] => [i + 1, r]))(
    "fails when rule %d is deleted",
    (_n, rule) => {
      expect(missing(text.replace(rule, ""), RULES)).toEqual([rule]);
    },
  );

  test("fails when rule 3 is replaced", () => {
    const rule3 = file.includes("tl-") ? `3. ${TL_RULE_3} Why:` : RULE_3;
    expect(missing(text.replace(rule3, "Use [live] freely."), RULES)).toEqual([RULES[2] ?? ""]);
  });
});

const RULE_6 =
  '6. A criterion "no other existing test file is edited" must add "except a forced edit of a schema literal or a budget line". Why: a criterion without that exception is a spec finding.';

describe("rule 6 of the TL reference", () => {
  const file = readFileSync(join(REPO_ROOT, "roles/tl-reference.md"), "utf8");
  const dir = tempDir();
  writeRolePrompt(dir, "tl");
  const embed = readFileSync(join(dir, "tl-reference.md"), "utf8");

  test.each([
    ["file", file],
    ["embed", embed],
  ])("is in the %s", (_name, text) => {
    expect(section(text)).toContain(RULE_6);
  });

  test("is missing when deleted from the file", () => {
    expect(section(file.replace(RULE_6, ""))).not.toContain(RULE_6);
  });
});
