/** scripts/test-run.sh on a tree with a recording bun: the exact bun arguments of the unit tier, in the main and the --measure run. */
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { RunOutput, RunRequest } from "../../../src/core/run.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

/**
 * Deadlines of the two calls a test makes (git init, one gate run). The gate run took 0.52 s at
 * p95 alone (20 runs, 4 cores, 60 s timeout); RUN_MS is over 10 times that, so load from other
 * test files does not kill it. 1 + 6 s of deadlines plus 1 s of setup: the 8 s budget.
 */
const GIT_MS = 1_000;
const RUN_MS = 6_000;
const STUB = `#!/bin/sh\nprintf '%s\\n' "$@" >> "$ARGS_FILE"\nexit 0\n`;
const UNIT_FILES = ["test/unit/a.test.ts", "test/unit/sub/b.test.ts"];

/** The deadlines this file passed to exec, in order (the gate run). */
const seen: number[] = [];
function execRecorded(req: RunRequest): Promise<RunOutput> {
  seen.push(req.timeoutMs);
  // hygiene-allow no-timeout: a wrapper; every call site in this file writes its own timeoutMs.
  return exec(req);
}

/** Runs the real script on a tiny tree whose bun is a stub; returns the recorded arguments. */
async function unitArgs(
  args: readonly string[],
): Promise<{ lines: string[]; report: string; code: number | null; runTimeoutMs: number }> {
  seen.length = 0;
  const dir = tempDir();
  const root = join(dir, "root");
  for (const sub of ["scripts", "lint", "test/integration"])
    mkdirSync(join(root, sub), { recursive: true });
  cpSync(join(REPO_ROOT, "scripts/test-run.sh"), join(root, "scripts/test-run.sh"));
  cpSync(join(REPO_ROOT, "lint/test-tiers.ts"), join(root, "lint/test-tiers.ts"));
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"));
  writeFileSync(join(root, "test/integration/manifest.json"), "[]");
  for (const f of UNIT_FILES) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), "");
  }
  const bun = join(dir, "stub-bun");
  writeFileSync(bun, STUB);
  chmodSync(bun, 0o755);
  const argsFile = join(dir, "args");
  writeFileSync(argsFile, "");
  const home = join(dir, "home");
  mkdirSync(home);
  const git = await exec({
    cmd: "git",
    args: ["init", "-q", root],
    purpose: "test: a git checkout for the gate's reports",
    timeoutMs: GIT_MS,
    env: childEnv(home),
  });
  expect(git.exitCode).toBe(0);
  const ran = await execRecorded({
    cmd: "bash",
    args: [join(root, "scripts/test-run.sh"), ...args],
    purpose: "test: the test gate on a tree with a recording bun",
    timeoutMs: RUN_MS,
    cwd: root,
    env: childEnv(home, {
      TMPDIR: dir,
      ARGS_FILE: argsFile,
      DEVD_TEST_RUN_BUN: bun,
      DEVD_TEST_RUN_LOAD: "0.5",
      DEVD_TEST_RUN_CORES: "8",
      DEVD_TEST_RUN_LIMITS_CMD: "true",
      DEVD_TEST_RUN_ADMIT_WAIT: "0",
      DEVD_TEST_RUN_SNAP_CMD: "false",
    }),
  });
  // The fixed name links to the report of this attempt, and bun gets that attempt's path.
  const link = join(root, ".git/devd-test-run/unit.junit.xml");
  const report = join(dirname(link), readlinkSync(link));
  // Only the final newline goes: an empty argument stays a line of its own.
  const lines = readFileSync(argsFile, "utf8").replace(/\n$/, "").split("\n");
  return { lines, report, code: ran.exitCode, runTimeoutMs: seen[0] ?? 0 };
}

describe("scripts/test-run.sh unit tier arguments", () => {
  const runs: [string, string[]][] = [
    ["the main run", []],
    ["the --measure=1 run", ["--measure=1"]],
  ];
  for (const [name, args] of runs) {
    test(`${name} passes the parallel, isolation, junit and file arguments in order`, async () => {
      const r = await unitArgs(args);
      // The first call is the unit tier; the tree has no integration file.
      expect(r.lines).toEqual([
        "test",
        "--preload",
        "./test/unit/guard.ts",
        "--timeout",
        "10000",
        "--parallel=4",
        "--no-isolate",
        "--max-concurrency=1",
        "--reporter=junit",
        `--reporter-outfile=${r.report}`,
        ...UNIT_FILES,
      ]);
      expect(r.code).toBe(0);
      expect(r.runTimeoutMs).toBe(RUN_MS);
    });
  }
});
