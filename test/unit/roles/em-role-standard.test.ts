/** The EM role follows the role prompt standard: reasons, one limits section, examples, size. */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";

/** A missing file reads as empty, so a base without the change fails by assertion. */
const read = (path: string) => {
  try {
    return readFileSync(join(REPO_ROOT, path), "utf8");
  } catch {
    return "";
  }
};
const role = read("roles/em.md");

/** The sections of a role text by header: the header line and its body. */
function sections(text: string): { header: string; body: string }[] {
  return text
    .split(/^(?=## )/m)
    .slice(1)
    .map((part) => ({ header: part.split("\n")[0] ?? "", body: part }));
}
const body = (name: string) => sections(role).find((s) => s.header.startsWith(name))?.body ?? "";
const outside = sections(role)
  .filter((s) => !/^## (Examples|Hard limits)/.test(s.header))
  .map((s) => s.body)
  .join("\n");

/** The prompt of each evaluation case: the task of a file case, the prompt of a directory case. */
function casePrompts(): string[] {
  const dir = join(REPO_ROOT, "evals/em/cases");
  return readdirSync(dir).map((name) => {
    const file = name.endsWith(".json") ? name : join(name, "case.json");
    const parsed: { task?: string; prompt?: string } = JSON.parse(
      readFileSync(join(dir, file), "utf8"),
    );
    return parsed.task ?? parsed.prompt ?? "";
  });
}

describe("docs/role-prompt-standard.md", () => {
  const doc = read("docs/role-prompt-standard.md");
  test("holds the 12 rules and names the three source pages", () => {
    const numbered = doc.split("\n").filter((l) => /^\d+\. /.test(l));
    expect(numbered).toHaveLength(12);
    for (const page of [
      "Effective context engineering for AI agents",
      "Prompting best practices",
      "Writing tools for agents",
    ])
      expect(doc).toContain(page);
  });
});

describe("roles/em.md", () => {
  test("every rule bullet and numbered rule ends with a Why clause", () => {
    const rules = outside
      .replace(/<example>[\s\S]*?<\/example>/g, "")
      .split("\n")
      .filter((l) => /^(- |\d+\. )/.test(l));
    expect(rules.length).toBeGreaterThan(30);
    for (const rule of rules) expect(rule).toContain("Why:");
    expect(role).not.toMatch(/reason (is )?not recorded/i);
  });

  test("every long instruction line carries its reason, and the reason closes it", () => {
    const lines = role
      .replace(/<example>[\s\S]*?<\/example>/g, "")
      .split("\n")
      .map((l) => l.trim())
      .filter((l, i) => i > 0 && l.length > 60 && !l.startsWith("#") && !l.endsWith(":"));
    expect(lines.filter((l) => !l.includes("Why:"))).toEqual([]);
    const trailing = lines.filter((l) => /[.;] [A-Z`]/.test(l.slice(l.lastIndexOf("Why:"))));
    expect(trailing).toEqual([]);
  });

  test("a prohibition word sits only in the Hard limits section, and each line names an action", () => {
    expect(outside).not.toMatch(/\b(never|do not|don't|must not|may not|cannot)\b/i);
    expect(sections(role).filter((s) => s.header.startsWith("## Hard limits"))).toHaveLength(1);
    const lines = body("## Hard limits")
      .split("\n")
      .filter((l) => l.startsWith("- "));
    expect(lines.length).toBeGreaterThan(5);
    for (const line of lines) {
      expect(line).toContain("Why:");
      expect(line).toMatch(/[;,] /);
    }
  });

  test("the Examples section holds 3 to 5 blocks with a situation, an action and a reason", () => {
    const blocks = [...body("## Examples").matchAll(/<example>([\s\S]*?)<\/example>/g)].map(
      (m) => m[1] ?? "",
    );
    expect(blocks.length).toBeGreaterThanOrEqual(3);
    expect(blocks.length).toBeLessThanOrEqual(5);
    for (const block of blocks) {
      expect(block).toMatch(/^Situation: .+/m);
      expect(block).toMatch(/^Action: .+/m);
      expect(block).toMatch(/^Why: .+/m);
    }
    const situations = blocks.map((b) => /^Situation: (.+)$/m.exec(b)?.[1]);
    expect(new Set(situations).size).toBe(blocks.length);
  });

  test("no example situation equals the prompt of an evaluation case", () => {
    const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
    const prompts = casePrompts().map(norm);
    expect(prompts.length).toBeGreaterThan(20);
    for (const prompt of prompts) expect(prompt).not.toBe("");
    for (const m of body("## Examples").matchAll(/^Situation: (.+)$/gm)) {
      const situation = norm(m[1] ?? "");
      for (const prompt of prompts) expect(prompt).not.toContain(situation);
    }
  });

  test("is at most 20,000 characters, opens with one sentence, has headed sections and no shouting", () => {
    expect(role.length).toBeGreaterThan(0);
    expect(role.length).toBeLessThanOrEqual(20_000);
    const first = role.split("\n")[0] ?? "";
    expect(first.startsWith("#")).toBe(false);
    expect(first.endsWith(".")).toBe(true);
    expect(first.match(/\. /g)).toBeNull();
    for (const s of sections(role)) expect(s.header).toMatch(/^##+ \S/);
    const allowed = new Set(["TL", "EM", "HQ", "ID"]);
    const shouted = role
      .replace(/`[^`]*`/g, "")
      .match(/\b[A-Z]{2,}\b/g)
      ?.filter((w) => !allowed.has(w));
    expect(shouted ?? []).toEqual([]);
  });
});
