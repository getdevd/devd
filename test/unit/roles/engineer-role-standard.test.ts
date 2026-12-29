/** The Engineer role follows the role prompt standard: reasons, one limits section, examples, size. */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { EngineerCase } from "../../../src/eval/engineer-case.ts";
import { rolePromptParts, writeRolePrompt } from "../../../src/sessions/roles.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** A file that the change adds reads as empty on the base, so the tests fail by assertion there. */
const read = (path: string) => {
  try {
    return readFileSync(join(REPO_ROOT, path), "utf8");
  } catch {
    return "";
  }
};
const role = read("roles/engineer.md");
const reference = read("roles/engineer-reference.md");

/** The size of `roles/engineer.md` on main after the rewrite, plus the 300 characters the owner need check may add. */
const SIZE_BEFORE = 29844 + 300 + 420;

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

describe("docs/role-prompt-standard.md", () => {
  const doc = read("docs/role-prompt-standard.md");

  test("holds the 12 rules and names the three source pages", () => {
    const numbered = doc.split("\n").filter((l) => /^\d+\. /.test(l));
    expect(numbered.map((l) => l.split(".")[0])).toEqual(
      Array.from({ length: 12 }, (_, i) => String(i + 1)),
    );
    for (const page of [
      "Effective context engineering for AI agents",
      "Prompting best practices",
      "Writing tools for agents",
    ])
      expect(doc).toContain(page);
  });
});

describe("roles/engineer.md and roles/engineer-reference.md", () => {
  test("every bullet and routine step ends its rule with a Why clause", () => {
    for (const text of [role, reference]) {
      const flatLines = text
        .replace(/```[\s\S]*?```/g, "")
        .replace(/<example>[\s\S]*?<\/example>/g, "")
        .split(/\n(?=- |\d+\. |## |\S)/)
        .filter((l) => /^(- |\d+\. )/.test(l));
      expect(flatLines.length).toBeGreaterThan(10);
      for (const line of flatLines) expect(line).toContain("Why:");
    }
    expect(role + reference).not.toMatch(/reason (is )?not recorded/i);
  });

  test("every instruction line, in a bullet, a step or a sub-paragraph, carries its reason", () => {
    for (const text of [role, reference]) {
      const lines = text
        .replace(/```[\s\S]*?```/g, "")
        .replace(/<example>[\s\S]*?<\/example>/g, "")
        .split("\n")
        .map((l) => l.trim())
        .filter(
          (l, i) =>
            i > 0 &&
            l.length > 60 &&
            !l.startsWith("#") &&
            !l.endsWith(":") &&
            !/^(Read this section|devd writes this file)/.test(l),
        );
      expect(lines.length).toBeGreaterThan(10);
      const without = lines.filter((l) => !l.includes("Why:"));
      expect(without).toEqual([]);
      // The reason closes the line: no further instruction follows the last Why clause.
      const trailing = lines.filter((l) => /[.;] [A-Z`]/.test(l.slice(l.lastIndexOf("Why:"))));
      expect(trailing).toEqual([]);
    }
  });

  test("a prohibition word sits only in a Hard limits section", () => {
    for (const text of [role, reference]) {
      const outside = instructionText(text).replace(/```[\s\S]*?```/g, "");
      expect(outside).not.toMatch(/\b(never|do not|don't|must not|may not|cannot(?! be met))\b/i);
      const hard = sections(text).filter((s) => s.header.startsWith("## Hard limits"));
      expect(hard).toHaveLength(1);
    }
    const hard = sections(role).find((s) => s.header.startsWith("## Hard limits"))?.body ?? "";
    const lines = hard.split("\n").filter((l) => l.startsWith("- "));
    expect(lines.length).toBeGreaterThan(5);
    for (const line of lines) {
      expect(line).toContain("Why:");
      // The action to take instead follows the limit, after a semicolon or a comma.
      expect(line).toMatch(/[;,] /);
    }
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
    const dir = join(REPO_ROOT, "evals/engineer/cases");
    const tasks = readdirSync(dir).map(
      (f) => EngineerCase.parse(JSON.parse(readFileSync(join(dir, f), "utf8"))).task,
    );
    const body = sections(role).find((s) => s.header.startsWith("## Examples"))?.body ?? "";
    for (const m of body.matchAll(/^Situation: (.+)$/gm)) {
      const situation = (m[1] ?? "").toLowerCase();
      for (const task of tasks) expect(task.toLowerCase()).not.toContain(situation);
    }
  });

  test("the role is not larger than before, opens with one sentence and keeps plain capitals", () => {
    expect(role.length).toBeLessThanOrEqual(SIZE_BEFORE);
    const first = role.split("\n")[0] ?? "";
    expect(first.startsWith("#")).toBe(false);
    expect(first.match(/\. /g)).toBeNull();
    expect(first.endsWith(".")).toBe(true);
    for (const s of sections(role)) expect(s.header).toMatch(/^## \S/);
    const allowed = new Set(["TL", "EM", "HQ", "CI", "PR", "API", "ID", "PASS", "FAIL"]);
    const shouted = (role + reference)
      .replace(/`[^`]*`/g, "")
      .match(/\b[A-Z]{2,}\b/g)
      ?.filter((w) => !allowed.has(w));
    expect(shouted ?? []).toEqual([]);
  });
});

describe("the written Engineer prompt", () => {
  test("holds the reference file beside it, and the Tester and verifier prompts are unchanged", () => {
    const dir = tempDir("engineer-role-standard");
    const path = writeRolePrompt(dir, "engineer");
    expect(readFileSync(path, "utf8")).toBe(`${role}\n${read("roles/autonomy.md")}`);
    expect(reference).not.toBe("");
    expect(readFileSync(join(dir, "engineer-reference.md"), "utf8")).toBe(reference);
    const flavors: ("tester" | "verifier")[] = ["tester", "verifier"];
    for (const flavor of flavors) {
      const other = tempDir(`engineer-role-standard-${flavor}`);
      const file = writeRolePrompt(other, "engineer", "ask", flavor);
      expect(readFileSync(file, "utf8")).toBe(
        `${read(`roles/${flavor}.md`)}\n${read("roles/autonomy.md")}`,
      );
      expect(readdirSync(other)).toEqual([`${flavor}.md`]);
      expect(Object.keys(rolePromptParts("engineer", flavor))).toEqual([
        `${flavor}.md`,
        "autonomy.md",
      ]);
    }
  });
});
