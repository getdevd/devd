/** The budget-table check of lint/test-tiers.ts: a row must name an integration file. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Manifest } from "../../../lint/test-tiers.ts";
import { HISTORICAL_8_CORE } from "../../helpers/budget-floors.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";

type Check = (
  table: Record<string, unknown>,
  files: string[],
  floors: Record<string, number>,
) => string[];

/** Loaded inside the test, so a base without the check fails by assertion, not on import. */
async function loadCheck(): Promise<Check> {
  const mod: { budgetTableProblems?: Check } | null = await import(
    "../../../lint/test-tiers.ts"
  ).catch(() => null);
  expect(mod?.budgetTableProblems).toBeDefined();
  return mod?.budgetTableProblems ?? (() => []);
}

const floors = { "a.test.ts": 1, "b.test.ts": 1 };
const entry = { old: 1, p95_ms: 100, new: 1 };

test("a row naming a unit test file is reported with the row and the file", async () => {
  const budgetTableProblems = await loadCheck();
  const unit = "test/unit/lint/x.test.ts";
  const problems = budgetTableProblems(
    { "a.test.ts": entry, [unit]: entry },
    ["a.test.ts"],
    floors,
  );
  expect(problems.length).toBe(1);
  expect(problems[0]).toContain(unit);
});

test("rows that all name manifest files give no problem", async () => {
  const budgetTableProblems = await loadCheck();
  const table = { "a.test.ts": entry, "b.test.ts": entry };
  expect(budgetTableProblems(table, ["a.test.ts", "b.test.ts"], floors)).toEqual([]);
});

test("the real budget table names only manifest files", async () => {
  const budgetTableProblems = await loadCheck();
  const read = (f: string) =>
    JSON.parse(readFileSync(join(REPO_ROOT, "test/integration", f), "utf8"));
  const files = Manifest.parse(read("manifest.json")).map((r) => r.file);
  expect(budgetTableProblems(read("budgets-4core.json"), files, HISTORICAL_8_CORE)).toEqual([]);
});
