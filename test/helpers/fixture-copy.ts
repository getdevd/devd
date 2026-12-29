/** What a lint fixture copies from the repo; it holds no process helper, so a unit test may read it. */

import { cpSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "./paths.ts";

/** The repo's real lint configs and the code they check. */
const COPIED = [
  "package.json",
  "bun.lock",
  "tsconfig.json",
  "biome.json",
  "knip.json",
  "bunfig.toml",
  ".dependency-cruiser.json",
  ".gitleaks.toml",
  ".gitignore",
  "lint",
  "scripts",
  "src",
  "roles",
  "test",
];

/** The checks that read the `test` tree (dependency-cruiser checks what the tests import); every other check gets an empty `test/` directory. */
const TEST_READERS: readonly string[] = [
  "tsc",
  "knip",
  "dependency-cruiser",
  "test-hygiene",
  "test-tiers",
];

/** Whether a fixture for these checks (all of them when undefined) needs the `test` tree. */
export function readsTests(checks?: readonly string[]): boolean {
  return checks === undefined || checks.some((c) => TEST_READERS.includes(c));
}

/** The entries `FixtureRepo.create` copies from the repo for these checks. */
export function copiedEntries(checks?: readonly string[]): string[] {
  return readsTests(checks) ? COPIED : COPIED.filter((e) => e !== "test");
}

/** Copies the entries for these checks into `dir`; a check that does not read `test/` gets an empty one. */
export function copyRepo(dir: string, checks?: readonly string[]): void {
  for (const entry of copiedEntries(checks))
    cpSync(join(REPO_ROOT, entry), join(dir, entry), { recursive: true });
  if (!readsTests(checks)) mkdirSync(join(dir, "test"));
}
