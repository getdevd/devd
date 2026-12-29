/** scripts/lint.sh gitleaks: the history scan starts at the merge base with origin/main. */
import { expect, test } from "bun:test";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The longest one git command may take. */
const GIT_MS = 5_000;
/** The longest one lint of the gitleaks check may take. */
const LINT_MS = 15_000;
/** The longest chain: thirteen git calls and three lints, plus setup. */
const TEST_MS = 13 * GIT_MS + 3 * LINT_MS + 10_000;

/** A token the default rules know (a GitHub personal access token), spliced so this file holds none. */
const token = (tail: string) => `${"ghp"}_${tail}${"x".repeat(36 - tail.length)}`;
const SECRET_A = token("aB3dE5gH7jK9mN1pQ3sT5vW7yZ");
const SECRET_B = token("zY8xW6vU4tS2rQ0pO8nM6lK4jI");

const GIT_ENV = {
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
};

/**
 * A repo with two secrets in its history, each added in one commit and removed in the next,
 * so only the history scan can find them: A before the merge base with origin/main, B after.
 */
async function repo() {
  const base = tempDir();
  const dir = join(base, "repo");
  const home = join(base, "home");
  mkdirSync(join(dir, "scripts"), { recursive: true });
  mkdirSync(home);
  cpSync(join(REPO_ROOT, "scripts/lint.sh"), join(dir, "scripts/lint.sh"));
  cpSync(join(REPO_ROOT, ".gitleaks.toml"), join(dir, ".gitleaks.toml"));
  const git = async (...args: string[]) => {
    const res = await exec({
      cmd: "git",
      args,
      purpose: "test: gitleaks range fixture",
      timeoutMs: GIT_MS,
      cwd: dir,
      env: childEnv(home, GIT_ENV),
    });
    expect({ args, code: res.exitCode }).toEqual({ args, code: 0 });
  };
  const commit = async (message: string) => {
    await git("add", "-A");
    await git("commit", "-q", "-m", message);
  };
  await git("init", "-q", "-b", "main");
  await commit("the lint files");
  writeFileSync(join(dir, "secretA.txt"), `token = ${SECRET_A}\n`);
  await commit("add the first secret");
  rmSync(join(dir, "secretA.txt"));
  await commit("remove the first secret");
  await git("update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(join(dir, "secretB.txt"), `token = ${SECRET_B}\n`);
  await commit("add the second secret");
  rmSync(join(dir, "secretB.txt"));
  await commit("remove the second secret");
  const lint = async (extra: Record<string, string> = {}) => {
    const res = await exec({
      cmd: "bash",
      args: ["scripts/lint.sh"],
      purpose: "test: lint the gitleaks check of a fixture",
      timeoutMs: LINT_MS,
      cwd: dir,
      env: childEnv(home, { LINT_CHECKS: "gitleaks", ...extra }),
    });
    return { code: res.exitCode, out: `${res.stdout}\n${res.stderr}` };
  };
  return { git, lint };
}

test(
  "a secret before the merge base is found only on request, and one after it always",
  async () => {
    const { git, lint } = await repo();
    // The default scan covers the commits since the merge base: the second secret only.
    const range = await lint();
    expect(range.code).toBe(1);
    expect(range.out).toContain("secretB.txt");
    expect(range.out).not.toContain("secretA.txt");
    // DEVD_LINT_FULL_HISTORY=1 scans every commit: both.
    const full = await lint({ DEVD_LINT_FULL_HISTORY: "1" });
    expect(full.code).toBe(1);
    expect(full.out).toContain("secretA.txt");
    expect(full.out).toContain("secretB.txt");
    // With no origin/main there is no base: the whole history is scanned.
    await git("update-ref", "-d", "refs/remotes/origin/main");
    const none = await lint();
    expect(none.code).toBe(1);
    expect(none.out).toContain("secretA.txt");
    expect(none.out).toContain("secretB.txt");
  },
  TEST_MS,
);
