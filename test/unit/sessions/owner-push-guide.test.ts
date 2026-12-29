/**
 * The owner push guide: one block in roles/em.md, embedded in the EM prompt and in no other
 * role's prompt. The text is read inside each test so a base without it fails by assertion.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EM_PERSONA_DEFAULT, writeRolePrompt } from "../../../src/sessions/roles.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

const GUIDE = `## Owner push guide

1. A blocker is a thing only the owner can clear: a credential, a payment, a goal, or a decision to cancel work; a thing the TL or EM can do is yours to do. Why: those four are the owner's reasons to ask.
2. Send spec-cap asks and cap-raise asks to the lead, outside the owner chat. Why: the lead answers them.
3. Use plain words, name each card by its id with a few words on what it is, and give each reviewer finding in your own words. Why: the owner decides from what you write.
`;

/** The release note and SUMMARY formats, held by the reference file. */
const FORMATS = [
  "- A release note is 2 or 3 plain lines about what the product gained. No card ids.",
  "- A SUMMARY has `Plans` (work filed and not started), `Progress` (work that passed or was fixed) and `Problems` (everything refused or stuck).",
];

const ROLES: ("tl" | "engineer")[] = ["tl", "engineer"];
const file = readFileSync(join(REPO_ROOT, "roles", "em.md"), "utf8");
const prompt = (role: "em" | "tl" | "engineer"): string =>
  readFileSync(writeRolePrompt(tempDir(), role, "ask"), "utf8");

/** The guide block of `text`: from its heading to the next heading or the end. */
const blockOf = (text: string): string => {
  const at = text.indexOf("## Owner push guide");
  expect(at).toBeGreaterThanOrEqual(0);
  const rest = text.slice(at);
  const next = rest.indexOf("\n## ", 1);
  return next < 0 ? rest : rest.slice(0, next + 1);
};

describe("Owner push guide", () => {
  test("roles/em.md holds the exact block", () => {
    expect(blockOf(file).trimEnd()).toBe(GUIDE.trimEnd());
  });

  test("each item says what it must", () => {
    const items = blockOf(file)
      .split("\n")
      .filter((l) => /^\d\. /.test(l));
    expect(items).toHaveLength(3);
    for (const w of ["credential", "payment", "goal", "cancel"]) expect(items[0]).toContain(w);
    expect(items[1]).toContain("spec-cap asks");
    expect(items[1]).toContain("cap-raise asks");
    expect(items[2]).toContain("reviewer finding in your own words");
    const reference = readFileSync(join(REPO_ROOT, "roles", "em-reference.md"), "utf8");
    for (const line of FORMATS) expect(reference).toContain(line);
    expect(file).not.toContain("2 or 3 plain lines");
    expect(file).not.toContain("`Plans`");
  });

  test("the EM prompt holds the block and the file text", () => {
    const em = prompt("em");
    expect(em).toContain(GUIDE.trimEnd());
    const autonomy = readFileSync(join(REPO_ROOT, "roles", "autonomy.md"), "utf8");
    // The embed rules: the file, then the persona section, then the shared autonomy text.
    expect(em).toBe(
      `${file}\n## Who you are\n\n${EM_PERSONA_DEFAULT}\n\n${autonomy}\n${readFileSync(join(REPO_ROOT, "roles", "environment-recovery.md"), "utf8")}`,
    );
  });

  test("the TL and Engineer prompts and files lack the block", () => {
    for (const role of ROLES) {
      expect(prompt(role)).not.toContain("Owner push guide");
      expect(readFileSync(join(REPO_ROOT, "roles", `${role}.md`), "utf8")).not.toContain(
        "OWNER_PUSH_GUIDE",
      );
    }
  });
});
