/**
 * The smallest tree a lint check needs to run and to fail on a bad file: the check's real
 * config, its real script and a few stand-in source files. A lint fixture builds this
 * instead of copying the whole repo, so a case costs the tool's own start-up and not a
 * copy and a lint of the repo's source.
 *
 * No check here needs the repo as a whole: each judges the files it is given (a type
 * error, an unused export, an import rule, a shell file, a secret, a lockfile, a tier
 * table). It holds no process helper, so a unit test may read it.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { REPO_ROOT } from "./paths.ts";

type Tree = {
  /** Real repo files and folders the check reads, copied as they are. */
  readonly real: readonly string[];
  /** The package.json script the check runs, if it runs one. */
  readonly script?: string;
  /** Stand-in files: path to text. */
  readonly files?: Readonly<Record<string, string>>;
};

const MAIN = '#!/usr/bin/env bun\nconsole.log("fixture");\n';
const OK_TEST = "export {};\n";

const TREES: Readonly<Record<string, Tree>> = {
  tsc: { real: ["tsconfig.json"], script: "lint:tsc", files: { "src/cli/main.ts": MAIN } },
  biome: {
    real: ["biome.json", "lint/no-as-cast.grit", "lint/no-bun-spawn.grit", "lint/no-date-now.grit"],
    script: "lint:biome",
    files: { "src/cli/main.ts": MAIN },
  },
  knip: {
    real: ["knip.json", "tsconfig.json"],
    script: "lint:knip",
    files: { "src/cli/main.ts": MAIN },
  },
  "dependency-cruiser": {
    real: [".dependency-cruiser.json", "tsconfig.json"],
    script: "lint:deps",
    files: {
      "src/cli/main.ts": MAIN,
      // The spawn helper the rule names, so a re-export of it resolves to a path it matches.
      "test/helpers/cli.ts": "export const exec = 1;\n",
      "test/unit/ok.test.ts": OK_TEST,
    },
  },
  shellcheck: { real: [] },
  gitleaks: { real: [".gitleaks.toml"] },
  audit: { real: ["scripts/audit.sh", "bun.lock"] },
  "test-hygiene": {
    real: ["lint/test-hygiene.ts", "lint/real-clock-lists.ts"],
    files: { "test/unit/ok.test.ts": OK_TEST },
  },
  "test-tiers": {
    real: ["lint/test-tiers.ts", "scripts/test-run.sh"],
    files: {
      "test/unit/ok.test.ts": OK_TEST,
      "test/integration/ok.test.ts": OK_TEST,
      "test/integration/manifest.json": `${JSON.stringify([
        { file: "ok.test.ts", why: "a stand-in file for the fixture", budget_s: 5 },
      ])}\n`,
      "test/integration/budgets-4core.json": `${JSON.stringify({
        "ok.test.ts": { old: 5, p95_ms: 100, new: 5 },
      })}\n`,
      "test/helpers/budget-floors.ts": `export const HISTORICAL_8_CORE: Record<string, number> = { "ok.test.ts": 5 };\n`,
    },
  },
};

/** package.json: the repo's own dev tools, the one script the check runs, no runtime dependency. */
function packageJson(script: string | undefined): string {
  const real = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  const scripts: Record<string, string> = { lint: real.scripts.lint };
  if (script !== undefined) scripts[script] = real.scripts[script];
  const pkg = {
    name: "fixture",
    type: "module",
    private: true,
    scripts,
    devDependencies: real.devDependencies,
  };
  return `${JSON.stringify(pkg, null, 2)}\n`;
}

/** Writes the minimal tree for `check` into `dir`. */
export function writeMinimalTree(dir: string, check: string): void {
  const tree = TREES[check];
  if (tree === undefined) throw new Error(`no minimal tree for the check ${check}`);
  for (const entry of [".gitignore", "scripts/lint.sh", ...tree.real]) {
    const from = join(REPO_ROOT, entry);
    if (!existsSync(from)) throw new Error(`the repo has no ${entry}`);
    mkdirSync(dirname(join(dir, entry)), { recursive: true });
    cpSync(from, join(dir, entry), { recursive: true });
  }
  writeFileSync(join(dir, "package.json"), packageJson(tree.script));
  for (const [path, text] of Object.entries(tree.files ?? {})) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  // One link to the real packages: no case writes under node_modules/.
  symlinkSync(join(REPO_ROOT, "node_modules"), join(dir, "node_modules"));
}
