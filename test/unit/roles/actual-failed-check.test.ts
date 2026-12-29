/** The Engineer and TL role texts say to find the actual failed check before escalating. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeRolePrompt } from "../../../src/sessions/roles.ts";
import { tempDir } from "../../helpers/tmp.ts";

function assembled(role: "engineer" | "tl" | "em"): string {
  const dir = tempDir("actual-check");
  const prompt = readFileSync(writeRolePrompt(dir, role), "utf8");
  // The TL and the EM read their reference file, which is written beside the prompt.
  const reference =
    role === "tl" || role === "em" ? readFileSync(join(dir, `${role}-reference.md`), "utf8") : "";
  return `${prompt}\n${reference}`.replace(/\s+/g, " ");
}

describe("actual failed check guidance", () => {
  test("engineer finds the actual error and fixes routine worktree formatting", () => {
    const t = assembled("engineer");
    expect(t).toContain(
      "When a check fails, read all of its output and its exit status before you act. Find the actual error and its file: a check can print informational findings before the error, so the first finding is not always the cause. Treat a warning as an error when the tool does, by its exit status or configuration.",
    );
    expect(t).toContain(
      "If the error is routine formatting or lint in a file inside your worktree scope, fix it there with the project's formatter, then rerun the check. Escalate shared-source work when the diagnostic shows a real regression outside the card's scope.",
    );
    expect(t).toContain("In a report, name the file and the kind of error in your own words.");
    expect(t).toContain(
      "Never copy output, environment values or credentials into a report; name the file and the kind of error.",
    );
  });

  test("tl gets the diagnostic before it blames shared code", () => {
    const t = assembled("tl");
    expect(t).toContain(
      "Before you blame shared code or file follow-up work for a failed check, get the underlying diagnostic: its exit status and the line that is the actual error, comparing the same revision where needed.",
    );
    expect(t).toContain(
      "A routine worktree formatting error goes back to the Engineer; a real shared regression gets a follow-up.",
    );
    expect(t).toContain(
      "In a report, name the file and the kind of error in your own words. Why: lines before the error are not the cause, and copied output can hold credentials.",
    );
  });
});

const SHARED =
  "Keep the real exit status, read the finished command's result, check a claimed state with a read command, never infer success from `tail`, `grep` or empty output.";
/** The Engineer holds the rule in two places: the principle and the hard limit. */
const ENGINEER_RULE =
  "Keep the real exit status, read the finished command's result, check a claimed state with a read command.";
const PARTS = [
  "keep the real exit status",
  "read the finished command's result",
  "check a claimed state with a read command",
  "infer success from `tail`, `grep` or empty output",
];
const ROLES: readonly ("tl" | "em" | "engineer")[] = ["tl", "em", "engineer"];
/** The TL holds the rule as one hard limit, with the same four parts. */
const TL_RULE =
  "Never infer success from `tail`, `grep` or empty output; keep the real exit status, read the finished command's result and check a claimed state with a read command.";
const ruleOf = (role: string): string =>
  role === "engineer" ? ENGINEER_RULE : role === "tl" ? TL_RULE : SHARED;
const hasAllParts = (text: string): boolean =>
  PARTS.every((p) => text.toLowerCase().includes(p.toLowerCase()));

describe("command result rule", () => {
  for (const role of ROLES) {
    test(`${role} prompt holds all four parts of the rule`, () => {
      const t = assembled(role);
      expect(t).toContain(ruleOf(role));
      expect(hasAllParts(t)).toBe(true);
    });

    test(`${role} prompt without the rule sentence is caught`, () => {
      const t = assembled(role).replace(ruleOf(role), "").replace("infer success from", "");
      expect(t).not.toContain(ruleOf(role));
      expect(hasAllParts(t)).toBe(false);
    });
  }
});

describe("recorded cause guidance", () => {
  test("engineer says what a recorded cause holds, in the saved-failure paragraph", () => {
    const t = assembled("engineer");
    const at = t.indexOf("Inspect the saved failure before any retry");
    expect(at).toBeGreaterThan(-1);
    const upToWhy = t.slice(at, t.indexOf("Why:", at));
    expect(upToWhy).toContain("devd verify --cause");
    expect(upToWhy).toContain("names the failing tests");
    expect(upToWhy).toContain("also fail on the base");
    expect(upToWhy).not.toContain(" - ");
  });
});
