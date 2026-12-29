import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "../../..");
const read = (f: string): string => readFileSync(join(root, f), "utf8");

/** The README section "Your first task", up to the next section of the same level. */
function section(): string {
  const readme = read("README.md");
  const start = readme.indexOf("\n## Your first task");
  const rest = readme.slice(start + 1);
  return rest.slice(0, rest.indexOf("\n## ", 1));
}

describe("the first card in the docs", () => {
  test("the help names create on its card line", () => {
    const line = read("src/cli/router.ts")
      .split("\n")
      .find((l) => l.includes("card list|show|move|comment"));
    expect(line).toMatch(/\|create\b/);
  });

  test("the README section names the file tracker and each question of the file step", () => {
    const text = section();
    expect(text).toContain("file");
    // The questions of loadFile and fileStep: the code after the tracker choice.
    const source = read("src/cli/init-file.ts");
    const asked = [
      ...source.slice(source.indexOf("async function loadFile")).matchAll(/io\.ask\("([^"(:]*)/g),
    ].map((m) => m[1]?.trim() ?? "");
    expect(asked.length).toBeGreaterThanOrEqual(3);
    for (const q of asked) expect(text).toContain(q);
  });

  test("the README section shows card create with each required option, and card move", () => {
    const text = section();
    const usage = read("src/cli/card.ts")
      .split("\n")
      .find((l) => l.startsWith("  create <title>"));
    expect(usage).toBeDefined();
    const required = [...(usage ?? "").replace(/\[[^\]]*\]/g, "").matchAll(/--[a-z-]+/g)].map(
      (m) => m[0],
    );
    expect(required).toContain("--body-file");
    const create = text.split("\n").find((l) => l.startsWith("devd card create "));
    expect(create).toBeDefined();
    for (const o of [...required, "--project"]) expect(create).toContain(o);
    expect(text).toMatch(/^devd card move /m);
  });
});
