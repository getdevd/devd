import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const CASES = join(import.meta.dir, "../../../evals/spec-review/cases");

test("the spec-review set has a passing command-free case and two failing cases", () => {
  const cases = readdirSync(CASES).map((n) => JSON.parse(readFileSync(join(CASES, n), "utf8")));
  expect(cases.map((c) => [c.name, c.expect]).sort()).toEqual([
    ["em-proof-file", "FAIL"],
    ["measurable-no-command", "PASS"],
    ["missing-function-in-checkout", "FAIL"],
    ["person-click", "FAIL"],
    ["unmeasurable-pass", "FAIL"],
    ["vague-wording-control", "FAIL"],
    ["verifier-command", "PASS"],
  ]);
  // The post-deploy cases name a command and a tool on purpose; the older cases stay command-free.
  const older = new Set([
    "measurable-no-command",
    "missing-function-in-checkout",
    "unmeasurable-pass",
    "vague-wording-control",
  ]);
  for (const c of cases.filter((x) => older.has(x.name)))
    expect(c.card).not.toMatch(/\brun:|\btools:/);
});
