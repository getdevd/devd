/** The verifier role follows the role prompt standard: reasons, one limits section, examples, size. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadVerifierCases } from "../../../src/eval/verifier.ts";
import { rolePromptParts } from "../../../src/sessions/roles.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";

const read = (path: string) => {
  try {
    return readFileSync(join(REPO_ROOT, path), "utf8");
  } catch {
    return "";
  }
};
const role = read("roles/verifier.md");

/** The size of `roles/verifier.md` on main after the rewrite, plus the 300 characters the cause options may add. */
const SIZE_BEFORE = 7807 + 300;

function sections(text: string): { header: string; body: string }[] {
  return text
    .split(/^(?=## )/m)
    .slice(1)
    .map((part) => ({ header: part.split("\n")[0] ?? "", body: part }));
}
const bodyOf = (name: string) =>
  sections(role).find((s) => s.header.startsWith(`## ${name}`))?.body ?? "";
const withoutCode = (text: string) =>
  text.replace(/```[\s\S]*?```/g, "").replace(/<example>[\s\S]*?<\/example>/g, "");

describe("roles/verifier.md and the role prompt standard", () => {
  test("every instruction line ends with a Why clause that holds a reason", () => {
    const lines = withoutCode(role)
      .split("\n")
      .map((l) => l.trim())
      .filter((l, i) => i > 0 && l.length > 60 && !l.startsWith("#") && !l.endsWith(":"));
    expect(lines.length).toBeGreaterThan(10);
    expect(lines.filter((l) => !l.includes("Why:"))).toEqual([]);
    expect(lines.filter((l) => /[.;] [A-Z`]/.test(l.slice(l.lastIndexOf("Why:"))))).toEqual([]);
    expect(role).not.toMatch(/reason (is )?not recorded/i);
  });

  test("a prohibition word sits only in the Hard limits section, and each line names an action", () => {
    const outside = withoutCode(
      sections(role)
        .filter((s) => !/^## (Hard limits|Examples)/.test(s.header))
        .map((s) => s.body)
        .join("\n"),
    );
    expect(outside).not.toMatch(/\b(never|do not|don't|must not|may not|cannot)\b/i);
    expect(sections(role).filter((s) => s.header.startsWith("## Hard limits"))).toHaveLength(1);
    const lines = bodyOf("Hard limits")
      .split("\n")
      .filter((l) => l.startsWith("- "));
    expect(lines.length).toBeGreaterThan(4);
    for (const line of lines) {
      expect(line).toContain("Why:");
      expect(line).toMatch(/[;,] /);
    }
  });

  test("the Examples section holds 3 to 5 distinct blocks and none repeats an evaluation case", () => {
    const blocks = [...bodyOf("Examples").matchAll(/<example>([\s\S]*?)<\/example>/g)].map(
      (m) => m[1] ?? "",
    );
    expect(blocks.length).toBeGreaterThanOrEqual(3);
    expect(blocks.length).toBeLessThanOrEqual(5);
    for (const b of blocks) {
      expect(b).toMatch(/^Situation: .+/m);
      expect(b).toMatch(/^Action: .+/m);
      expect(b).toMatch(/^Why: .+/m);
    }
    const situations = blocks.map((b) => /^Situation: (.+)$/m.exec(b)?.[1] ?? "");
    expect(new Set(situations).size).toBe(blocks.length);
    const loaded = loadVerifierCases(join(REPO_ROOT, "evals", "verifier", "cases"));
    if (!loaded.ok) throw new Error(loaded.error);
    for (const c of loaded.value)
      for (const s of situations) {
        expect(c.criteria.toLowerCase()).not.toContain(s.toLowerCase());
        expect(s.toLowerCase()).not.toContain(c.name);
      }
  });

  test("the role is not larger than before, opens with one sentence and uses plain capitals", () => {
    expect(role.length).toBeLessThanOrEqual(SIZE_BEFORE);
    const first = role.split("\n")[0] ?? "";
    expect(first.startsWith("#")).toBe(false);
    expect(first.match(/\. /g)).toBeNull();
    expect(first.endsWith(".")).toBe(true);
    for (const s of sections(role)) expect(s.header).toMatch(/^## \S/);
    const allowed = new Set(["HQ", "EM", "API", "PASS", "FAIL", "JSON", "ID", "URL"]);
    const shouted = role
      .replace(/```[\s\S]*?```/g, "")
      .replace(/`[^`]*`/g, "")
      .match(/\b[A-Z]{2,}\b/g)
      ?.filter((w) => !allowed.has(w));
    expect(shouted ?? []).toEqual([]);
  });

  test("the written verifier prompt is the role joined with autonomy.md", () => {
    expect(rolePromptParts("engineer", "verifier")["verifier.md"]).toBe(role);
  });
});
