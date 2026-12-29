/** The TL role follows the role prompt standard: reasons, one limits section, examples, size. */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeRolePrompt } from "../../../src/sessions/roles.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** A file that the change lacks reads as empty on the base, so the tests fail by assertion there. */
const read = (path: string) => {
  try {
    return readFileSync(join(REPO_ROOT, path), "utf8");
  } catch {
    return "";
  }
};
const role = read("roles/tl.md");
const scan = read("roles/tl-scan.md");
const reference = read("roles/tl-reference.md");
const files = [role, scan, reference];

/** The sizes of the three TL role files before the rewrite, in characters. */
const SIZE_BEFORE = { prompt: 17163, all: 43574 };

/** The sections of a role text by header: the header line and its body. */
function sections(text: string): { header: string; body: string }[] {
  return text
    .split(/^(?=## )/m)
    .slice(1)
    .map((part) => ({ header: part.split("\n")[0] ?? "", body: part }));
}

/** The text of a role file outside its `Hard limits` and `Examples` sections. */
const instructionText = (text: string) =>
  sections(text)
    .filter((s) => !s.header.startsWith("## Examples"))
    .filter((s) => !s.header.startsWith("## Hard limits"))
    .map((s) => s.body)
    .join("\n");

/** Each rule of a file: a bullet, a numbered step, or a table row of the tick table. */
const rulesOf = (text: string) =>
  text
    .replace(/<example>[\s\S]*?<\/example>/g, "")
    .split(/\n(?=- |\d+\. |\| `)/)
    .filter((l) => /^(- |\d+\. |\| `)/.test(l));

describe("the rules of roles/tl.md, roles/tl-scan.md and roles/tl-reference.md", () => {
  test("every bullet, step and tick row ends with a Why clause", () => {
    for (const text of files) {
      const rules = rulesOf(text);
      expect(rules.length).toBeGreaterThan(5);
      for (const rule of rules) expect(rule).toContain("Why:");
    }
    expect(files.join("\n")).not.toMatch(/reason (is )?not recorded/i);
  });

  test("every sentence line of instruction carries its reason", () => {
    for (const text of files) {
      const lines = text
        .replace(/<example>[\s\S]*?<\/example>/g, "")
        .split("\n")
        .map((l) => l.trim())
        .filter(
          (l, i) =>
            i > 0 &&
            l.length > 60 &&
            !l.startsWith("#") &&
            !l.startsWith("|--") &&
            !l.startsWith("| Line") &&
            !l.endsWith(":"),
        );
      expect(lines.length).toBeGreaterThan(10);
      expect(lines.filter((l) => !l.includes("Why:"))).toEqual([]);
    }
  });

  test("a prohibition word sits only in the Hard limits section", () => {
    const banned = /\b(never|do not|don't|must not|may not|cannot)\b/i;
    for (const text of files) {
      const outside = instructionText(text).replace(/`[^`]*`/g, "");
      expect(outside).not.toMatch(banned);
    }
    for (const text of [role, reference]) {
      const hard = sections(text).filter((s) => s.header.startsWith("## Hard limits"));
      expect(hard).toHaveLength(1);
      const lines = (hard[0]?.body ?? "").split("\n").filter((l) => l.startsWith("- "));
      expect(lines.length).toBeGreaterThan(5);
      for (const line of lines) {
        expect(line).toContain("Why:");
        // The action to take instead follows the limit, after a semicolon or a comma.
        expect(line).toMatch(/[;,] /);
      }
    }
    expect(sections(scan).filter((s) => s.header.startsWith("## Hard limits"))).toHaveLength(0);
  });

  test("the Examples section holds 3 to 5 blocks of a situation, an action and a reason", () => {
    const body = sections(role).find((s) => s.header.startsWith("## Examples"))?.body ?? "";
    const blocks = [...body.matchAll(/<example>([\s\S]*?)<\/example>/g)].map((m) => m[1] ?? "");
    expect(blocks.length).toBeGreaterThanOrEqual(3);
    expect(blocks.length).toBeLessThanOrEqual(5);
    for (const block of blocks) {
      expect(block).toMatch(/^Situation: .+/m);
      expect(block).toMatch(/^Action: .+/m);
      expect(block).toMatch(/^Why: .+/m);
    }
    expect(new Set(blocks.map((b) => /^Situation: (.+)$/m.exec(b)?.[1])).size).toBe(blocks.length);
  });

  test("no example repeats the task of an evaluation case", () => {
    const dir = join(REPO_ROOT, "evals/tl/cases");
    const tasks = readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => String(JSON.parse(readFileSync(join(dir, f), "utf8")).task ?? ""));
    expect(tasks.length).toBeGreaterThan(30);
    const body = sections(role).find((s) => s.header.startsWith("## Examples"))?.body ?? "";
    for (const m of body.matchAll(/^Situation: (.+)$/gm)) {
      const situation = (m[1] ?? "").toLowerCase();
      for (const task of tasks) expect(task.toLowerCase()).not.toContain(situation);
    }
  });

  test("the role is not larger than before, opens with one sentence and keeps plain capitals", () => {
    expect(role.length + scan.length).toBeLessThanOrEqual(SIZE_BEFORE.prompt);
    expect(role.length + scan.length + reference.length).toBeLessThanOrEqual(SIZE_BEFORE.all);
    const first = role.split("\n")[0] ?? "";
    expect(first.startsWith("#")).toBe(false);
    expect(first.match(/\. /g)).toBeNull();
    expect(first.endsWith(".")).toBe(true);
    for (const text of files) for (const s of sections(text)) expect(s.header).toMatch(/^## \S/);
    const allowed = new Set(["TL", "EM", "HQ", "CI", "PR", "API", "ID", "PASS", "FAIL", "JSON"]);
    const shouted = files
      .join("\n")
      .replace(/`[^`]*`/g, "")
      .match(/\b[A-Z]{2,}\b/g)
      ?.filter((w) => !allowed.has(w));
    expect(shouted ?? []).toEqual([]);
  });

  test("no rule sits in two files: each file states a trigger once", () => {
    // The closeout parts and the spec-cap choices are the markers of two long rules.
    expect(scan).toContain("`What:`");
    expect(role).not.toContain("`What:`");
    expect(reference).not.toContain("`What:`");
    expect(reference.split("`split` when the card has two goals").length).toBe(2);
    expect(role).not.toContain("`split` when the card has two goals");
  });

  test("each statement about a review cap names its trigger", () => {
    // The tick raises the cap of a blocked review failure; the TL raises it for the two other triggers.
    expect(scan).toContain("`cap-reached`, `rebase-cap-reached`");
    expect(scan).toContain("`devd tick` raises that cap");
    const caps = sections(reference).find((s) => s.header.startsWith("## Review caps"))?.body ?? "";
    expect(caps).toContain("For the line `<card> is at the review cap limit`");
    expect(caps).toContain("For a review dispute ask from an Engineer");
    expect(caps).toContain("`cap-reached`, which the tick step raise-cap handles");
  });
});

describe("the written TL prompt", () => {
  test("holds the three role texts and the reference file beside it", () => {
    const dir = tempDir("tl-role-standard");
    const path = writeRolePrompt(dir, "tl");
    const prompt = readFileSync(path, "utf8");
    expect(prompt.startsWith(role)).toBe(true);
    expect(prompt).toContain(scan);
    expect(reference).not.toBe("");
    expect(readFileSync(join(dir, "tl-reference.md"), "utf8")).toBe(reference);
  });
});
