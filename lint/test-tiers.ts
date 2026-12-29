/**
 * The test-tiers check of the lint gate (scripts/lint.sh), also run by the full test
 * gate (scripts/test-run.sh). Every test file lives in exactly one tier, and every
 * integration file has a budget:
 *
 *   - A file under test/ named *.test.ts, *_test.ts, *.spec.ts or *_spec.ts is under
 *     test/unit/ or test/integration/; anything else is a stray and fails.
 *   - test/integration/manifest.json has one row per integration file: the file (from
 *     test/integration/), why it needs the real thing, and its budget in seconds. A
 *     file without a row, a row without a file, or a repeated row fails.
 *   - Each budget fits in the integration tier's deadline (scripts/test-run.sh). A
 *     budget is twice the slower platform's p95 (`bun run test:gate -- --measure=5`),
 *     a kill threshold, so the budgets add up to more than the tier: the tier's own
 *     deadline is the hard limit on the whole run.
 *   - Each row of test/integration/budgets-4core.json names a file of the manifest, and each
 *     manifest file has a row there and a floor in test/helpers/budget-floors.ts.
 *
 * usage: bun lint/test-tiers.ts [root]   (root defaults to the current directory)
 *        bun lint/test-tiers.ts --list <dir...>   (the test files under each dir)
 * Prints one line per problem and exits 1 if there is any.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { z } from "zod";

const TEST_FILE = /(\.test|_test|\.spec|_spec)\.ts$/;

/** The shape of manifest.json; `light` marks a fast file that a full run batches with others. */
export const Manifest = z.array(
  z.strictObject({
    file: z.string().min(1),
    why: z.string().min(10),
    budget_s: z.number().positive(),
    light: z.boolean().optional(),
  }),
);

/** The test files under `dir`, relative to `root`, sorted: the one predicate. */
function testFiles(root: string, dir: string): string[] {
  return readdirSync(join(root, dir), { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && TEST_FILE.test(e.name))
    .map((e) => relative(root, join(e.parentPath, e.name)))
    .sort();
}

/** The problems of the manifest rows against the integration files and the tier budget. */
function rowProblems(
  root: string,
  rows: z.infer<typeof Manifest>,
  integration: string[],
): string[] {
  const problems: string[] = [];
  const named = rows.map((r) => r.file);
  for (const f of integration) {
    if (!named.includes(f)) problems.push(`test/integration/${f}: no row in manifest.json`);
  }
  for (const [i, r] of rows.entries()) {
    if (!integration.includes(r.file)) {
      problems.push(`manifest.json: ${r.file} is not an integration test file`);
    }
    if (named.indexOf(r.file) !== i) problems.push(`manifest.json: ${r.file} has two rows`);
  }
  const script = readFileSync(join(root, "scripts/test-run.sh"), "utf8");
  const budget = Number(/^INTEGRATION_BUDGET_S=(\d+)$/m.exec(script)?.[1] ?? Number.NaN);
  for (const r of rows) {
    if (!(r.budget_s <= budget)) {
      problems.push(`manifest.json: ${r.file} has ${r.budget_s} s, over the ${budget} s tier`);
    }
  }
  return problems;
}

/**
 * Both directions of the budget lists: a table row that names no integration file (a unit
 * test, say), and a manifest file with no table row or no 8-core floor.
 */
export function budgetTableProblems(
  table: Record<string, unknown>,
  manifestFiles: string[],
  floors: Record<string, number>,
): string[] {
  const problems = Object.keys(table)
    .filter((file) => !manifestFiles.includes(file))
    .map((file) => `budgets-4core.json: row ${file} is not an integration file in manifest.json`);
  for (const file of manifestFiles) {
    if (!(file in table)) {
      problems.push(`${file} is in manifest.json but has no row in budgets-4core.json`);
    }
    if (!(file in floors)) {
      problems.push(`${file} is in manifest.json but has no floor in budget-floors.ts`);
    }
  }
  return problems;
}

/** The 8-core floors of the root, read only when it has a budget table. */
async function floorsOf(root: string): Promise<Record<string, number>> {
  const mod: { HISTORICAL_8_CORE: Record<string, number> } = await import(
    join(root, "test/helpers/budget-floors.ts")
  );
  return mod.HISTORICAL_8_CORE;
}

async function manifestProblems(root: string, files: string[]): Promise<string[]> {
  const integration = files
    .filter((f) => f.startsWith("test/integration/"))
    .map((f) => f.slice("test/integration/".length));
  const manifestPath = join(root, "test/integration/manifest.json");
  if (!existsSync(manifestPath)) return ["test/integration/manifest.json is missing"];
  const parsed = Manifest.safeParse(JSON.parse(readFileSync(manifestPath, "utf8")));
  if (!parsed.success) {
    return [`test/integration/manifest.json: ${z.prettifyError(parsed.error)}`];
  }
  const problems = rowProblems(root, parsed.data, integration);
  const tablePath = join(root, "test/integration/budgets-4core.json");
  if (existsSync(tablePath)) {
    const table: Record<string, unknown> = JSON.parse(readFileSync(tablePath, "utf8"));
    problems.push(
      ...budgetTableProblems(
        table,
        parsed.data.map((r) => r.file),
        await floorsOf(root),
      ),
    );
  }
  return problems;
}

async function main(): Promise<void> {
  // `--list <dir...>`: print the test files under each dir (from the current directory),
  // so scripts/test-run.sh lists and runs exactly the files this check counts.
  if (process.argv[2] === "--list") {
    for (const dir of process.argv.slice(3)) {
      for (const f of testFiles(process.cwd(), dir)) console.log(f);
    }
    process.exit(0);
  }

  const root = process.argv[2] ?? process.cwd();
  const files = testFiles(root, "test");
  const problems = files
    .filter((f) => !f.startsWith("test/unit/") && !f.startsWith("test/integration/"))
    .map((f) => `${f}: a test file outside test/unit/ and test/integration/`);
  problems.push(...(await manifestProblems(root, files)));

  for (const p of problems) console.log(p);
  if (problems.length > 0) {
    console.log(`test-tiers: ${problems.length} problem(s)`);
    process.exit(1);
  }
  console.log(
    `test-tiers: ${files.length} test files in two tiers, every integration file budgeted`,
  );
}

if (import.meta.main) await main();
