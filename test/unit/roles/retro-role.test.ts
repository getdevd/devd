/** The retro role file follows the role prompt standard. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const text = readFileSync(join(import.meta.dir, "../../../roles/retro.md"), "utf8");

test("roles/retro.md is short, names the merge and finding commands and has 3 to 5 examples", () => {
  expect(text.length).toBeLessThanOrEqual(4500);
  expect(text).toContain("devd gap resource merge");
  expect(text).toContain("devd retro finding add");
  const examples = text.match(/<example>/g)?.length ?? 0;
  expect(examples).toBeGreaterThanOrEqual(3);
  expect(examples).toBeLessThanOrEqual(5);
});

test("roles/retro.md has no capital-letter emphasis", () => {
  const words = text.match(/\b[A-Z]{3,}\b/g) ?? [];
  expect(words).toEqual([]);
});

test("roles/retro.md gives a reason for each rule", () => {
  const rules = text.split("\n").filter((l) => l.startsWith("- "));
  expect(rules.length).toBeGreaterThan(8);
  for (const rule of rules) expect(rule).toContain("Why:");
});
