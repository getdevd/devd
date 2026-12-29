/**
 * The per-file budgets in test/integration/manifest.json hold the 4-core measurement of
 * test/integration/budgets-4core.json: for each file the 8-core value ("old"), the p95
 * measured by `scripts/test-run.sh --measure=5` on an idle 4-core worker, and the budget
 * the manifest must hold ("new"). A budget is the larger of the old value and twice the
 * p95 rounded up to a whole second, so a budget never falls below its 8-core value.
 * An entry may carry an `override` with a written reason: its budget is then the override's,
 * and it must be above that rule. Without a reason the override is refused.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HISTORICAL_8_CORE } from "../../helpers/budget-floors.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";

type Row = { file: string; budget_s: number };
type Override = { budget_s: number; reason: string };
type Entry = { old: number; p95_ms: number; new: number; override?: Override };

const DIR = join(REPO_ROOT, "test", "integration");
const manifest: Row[] = JSON.parse(readFileSync(join(DIR, "manifest.json"), "utf8"));
const TABLE = join(DIR, "budgets-4core.json");

/** The table, or undefined while the file is missing: a test then fails by assertion. */
function readTable(): Record<string, Entry> | undefined {
  return existsSync(TABLE) ? JSON.parse(readFileSync(TABLE, "utf8")) : undefined;
}

/** Twice the p95 (whole milliseconds), rounded up to a whole second. */
function twiceP95(p95Ms: number): number {
  return Math.ceil((2 * p95Ms) / 1000);
}

/** Why `budget_s` (the manifest) or the entry's `new` is not the budget the entry allows, or undefined. */
function budgetProblem(entry: Entry, budget_s: number): string | undefined {
  const rule = Math.max(entry.old, twiceP95(entry.p95_ms));
  let allowed = rule;
  if (entry.override !== undefined) {
    if (entry.override.reason.trim() === "") return "override has no reason";
    if (entry.override.budget_s <= rule) return "override is not above the rule";
    allowed = entry.override.budget_s;
  }
  if (entry.new !== allowed) return `new is ${entry.new}, not ${allowed}`;
  if (budget_s !== entry.new) return `manifest has ${budget_s}, not ${entry.new}`;
  return undefined;
}

describe("budgetProblem", () => {
  const over = { budget_s: 8, reason: "waits" };
  test("a file at the rule has no problem", () => {
    expect(budgetProblem({ old: 3, p95_ms: 1100, new: 3 }, 3)).toBeUndefined();
  });
  test("a budget above the rule without an override is refused", () => {
    expect(budgetProblem({ old: 3, p95_ms: 1100, new: 8 }, 8)).toBe("new is 8, not 3");
  });
  test("a manifest budget that differs from the table is refused", () => {
    expect(budgetProblem({ old: 3, p95_ms: 1100, new: 3 }, 8)).toBe("manifest has 8, not 3");
  });
  test("an override above the rule with a reason is accepted", () => {
    expect(budgetProblem({ old: 3, p95_ms: 1100, new: 8, override: over }, 8)).toBeUndefined();
  });
  test("an override with no reason is refused", () => {
    const entry = { old: 3, p95_ms: 1100, new: 8, override: { budget_s: 8, reason: " " } };
    expect(budgetProblem(entry, 8)).toBe("override has no reason");
  });
  test("an override not above the rule is refused", () => {
    const entry = { old: 3, p95_ms: 1100, new: 3, override: { budget_s: 3, reason: "x" } };
    expect(budgetProblem(entry, 3)).toBe("override is not above the rule");
  });
});

describe("per-file budgets measured on 4 cores", () => {
  test("every manifest file has an entry in the table", () => {
    const table = readTable();
    expect(table).toBeDefined();
    const missing = manifest
      .filter((row) => table?.[row.file] === undefined)
      .map((row) => row.file);
    expect(missing).toEqual([]);
  });

  test("the table has no entry for a file that is not in the manifest", () => {
    const table = readTable();
    expect(table).toBeDefined();
    const files = new Set(manifest.map((row) => row.file));
    expect(Object.keys(table ?? {}).filter((file) => !files.has(file))).toEqual([]);
  });

  for (const row of manifest) {
    test(`${row.file}: budget_s is max(old, 2 x p95 rounded up)`, () => {
      const entry = readTable()?.[row.file];
      expect(entry).toBeDefined();
      if (entry === undefined) return;
      const historical = HISTORICAL_8_CORE[row.file];
      expect(historical).toBeDefined();
      if (historical === undefined) return;
      expect(entry.old).toBe(historical);
      expect(row.budget_s).toBeGreaterThanOrEqual(historical);
      expect(budgetProblem(entry, row.budget_s)).toBeUndefined();
      expect(row.budget_s).toBeGreaterThanOrEqual(entry.old);
    });
  }
});
