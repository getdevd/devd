/**
 * The EM role holds each repeated subject once and points to roles/em-reference.md for its
 * reference material. A model cannot be unit tested, so this checks the shipped text: the
 * size, the four merged rules, the pointer lines and the reference topics.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeRolePrompt } from "../../../src/sessions/roles.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The text of a file, or "" when it is missing, so a base without the file fails by assertion. */
const read = (name: string): string => {
  try {
    return readFileSync(join(REPO_ROOT, name), "utf8");
  } catch {
    return "";
  }
};
const role = read("roles/em.md");
const reference = read("roles/em-reference.md");
const roleLines = role.split("\n");
const REFERENCE_PATH = "roles/em-reference.md";

/** The lines of `text` that hold `part`. */
const linesWith = (text: string, part: string): string[] =>
  text.split("\n").filter((l) => l.includes(part));

describe("roles/em.md size and merged rules", () => {
  test("is at most 20,000 characters", () => {
    expect(role.length).toBeLessThanOrEqual(20_000);
  });

  test("holds one rule on how to answer a TL ask, with its owner routing", () => {
    const rule = linesWith(role, "A TL ask:");
    expect(rule).toHaveLength(1);
    for (const part of [
      "the card, the code (read only) and `decisions.md`",
      "name the decision you used",
      "spending money, deleting data or changing a decision",
      '`devd ask owner "<question>"`',
      '`devd answer <msg-id> "<text>"`',
      '`devd answer <msg-id> "<your decision>"`',
      "`devd card comment`",
      "Every ask ends with a `devd answer`",
    ])
      expect(rule[0]).toContain(part);
    expect(linesWith(role, "When a TL asks you a question")).toEqual([]);
    expect(linesWith(role, "When neither a standing decision nor your judgement")).toEqual([]);
  });

  test("holds one rule for a wake and one for an incoming message", () => {
    expect(linesWith(role, "A wake is a hint")).toHaveLength(1);
    expect(linesWith(role, "read every pending message")).toHaveLength(1);
    expect(linesWith(role, "Ack a message first")).toHaveLength(1);
    expect(linesWith(role, "skip a message id you have already seen")).toHaveLength(1);
    expect(linesWith(role, "On a wake, run")).toEqual([]);
  });

  test("holds the release question once, with the approval check and the ban", () => {
    const rule = linesWith(role, "A release question from a TL");
    expect(rule).toHaveLength(1);
    expect(rule[0]).toContain(
      "when a standing decision in the owner decisions file ~/.devd/decisions.md approves the release",
    );
    expect(rule[0]).toContain("when no standing decision covers the release");
    expect(rule[0]).toContain(
      "write in a comment or an answer that a standing decision approved it when one did",
    );
    expect(role).not.toMatch(/\bd-[0-9a-f]{8}\b/);
  });

  test("lists the owner topics in one rule", () => {
    const rule = linesWith(role, "Ask the owner first about");
    expect(rule).toHaveLength(1);
    for (const topic of [
      "spending money",
      "credentials or broadening access",
      "deleting data",
      "a release with no standing yes",
      "changing a goal or a decision",
    ])
      expect(rule[0]).toContain(topic);
    expect(linesWith(role, "You ask the owner first before")).toEqual([]);
  });

  test("holds no rule on the options of an Engineer start", () => {
    for (const option of ["--tool", "--tier", "extra_tools", "max_tier"])
      expect(role).not.toContain(option);
  });
});

describe("roles/em-reference.md and the pointer lines", () => {
  const TOPICS: [string, string, string[]][] = [
    ["Name, pronouns and voice", "devd em set name", ["devd em set voice", "`devd em undo`"]],
    ["Planner", "devd spawn planner", ["--topic"]],
    ["Writing criteria", "## Writing criteria", ["untagged_slow_criteria", "gate criterion reads"]],
    ["Release note and `SUMMARY` formats", "A release note is 2 or 3", ["`Plans`", "`Problems`"]],
    ["Routine actions", "## Routine actions", ["devd verify --reset", "devd review raise-cap"]],
    ["Card order", "## Card order", ["devd card next --clear"]],
    ["Engineer start options", "--tier-reason", ["--tool", "max_tier"]],
  ];

  test.each(TOPICS)("the reference holds the topic %s", (_name, key, more) => {
    expect(reference).toContain(key);
    for (const part of more) expect(reference).toContain(part);
  });

  test("the role holds exactly one pointer line for each topic and none for any other", () => {
    const pointers = roleLines.filter((l) => l.includes(REFERENCE_PATH));
    expect(pointers).toHaveLength(TOPICS.length);
    for (const [name] of TOPICS) {
      const mine = pointers.filter((l) => l.replace(/^- |^\d\. /, "").startsWith(name));
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatch(/read roles\/em-reference\.md (when|before) /);
    }
  });

  test("a moved topic is absent from the role", () => {
    for (const [, key] of TOPICS.slice(0, 6)) expect(role).not.toContain(key);
    expect(role).not.toContain("untagged_slow_criteria");
    expect(role).not.toContain("devd verify queue");
  });
});

describe("the EM prompt", () => {
  test("holds the role file and the reference file sits beside it", () => {
    const dir = join(tempDir(), "roles");
    const path = writeRolePrompt(dir, "em");
    const prompt = readFileSync(path, "utf8");
    expect(prompt.startsWith(role)).toBe(true);
    expect(prompt).toContain("## Who you are");
    const beside = join(dir, "em-reference.md");
    expect(existsSync(beside) ? readFileSync(beside, "utf8") : null).toBe(reference);
  });
});
