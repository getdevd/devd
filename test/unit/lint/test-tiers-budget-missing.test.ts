/** The budget-table check of lint/test-tiers.ts also reports a manifest file with no row or floor. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";

type Check = (
  table: Record<string, unknown>,
  files: string[],
  floors: Record<string, number>,
) => string[];
type Tiers = {
  budgetTableProblems?: Check;
  Manifest?: { parse(x: unknown): { file: string }[] };
};

/** Loaded inside the test, so a base without the check fails by assertion, not on import. */
async function load() {
  const tiers: Tiers = await import("../../../lint/test-tiers.ts").catch(() => ({}));
  const mod: { HISTORICAL_8_CORE?: Record<string, number> } = await import(
    "../../helpers/budget-floors.ts"
  ).catch(() => ({}));
  expect(tiers.budgetTableProblems).toBeDefined();
  expect(tiers.Manifest).toBeDefined();
  expect(mod.HISTORICAL_8_CORE).toBeDefined();
  return {
    check: tiers.budgetTableProblems ?? (() => []),
    manifest: tiers.Manifest,
    floors: mod.HISTORICAL_8_CORE ?? {},
  };
}

const entry = { old: 1, p95_ms: 100, new: 1 };

test("a manifest file with no table row gives one problem naming the file and the table", async () => {
  const { check } = await load();
  const problems = check({}, ["a.test.ts"], { "a.test.ts": 1 });
  expect(problems.length).toBe(1);
  expect(problems[0]).toContain("a.test.ts");
  expect(problems[0]).toContain("budgets-4core.json");
});

test("a manifest file with no floor gives one problem naming the file and the floors", async () => {
  const { check } = await load();
  const problems = check({ "a.test.ts": entry }, ["a.test.ts"], {});
  expect(problems.length).toBe(1);
  expect(problems[0]).toContain("a.test.ts");
  expect(problems[0]).toContain("budget-floors.ts");
});

test("a file with a row and a floor gives no problem", async () => {
  const { check } = await load();
  expect(check({ "a.test.ts": entry }, ["a.test.ts"], { "a.test.ts": 1 })).toEqual([]);
});

test("a row that names no integration file is still reported", async () => {
  const { check } = await load();
  const problems = check({ "x.test.ts": entry }, [], {});
  expect(problems.length).toBe(1);
  expect(problems[0]).toContain("x.test.ts");
});

test("the real three lists give no problem", async () => {
  const { check, manifest, floors } = await load();
  const read = (f: string) =>
    JSON.parse(readFileSync(join(REPO_ROOT, "test/integration", f), "utf8"));
  const files = (manifest?.parse(read("manifest.json")) ?? []).map((r) => r.file);
  expect(files.length).toBeGreaterThan(0);
  expect(check(read("budgets-4core.json"), files, floors)).toEqual([]);
});
