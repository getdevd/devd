/**
 * scripts/lint.sh's own budget, on a copy of the script with a 2 s budget and a fake
 * bun for the test-hygiene check. A check that hangs is killed at the budget with its
 * whole process tree, and the lint fails; a quick one passes with its time printed.
 */
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { startedIn, stillRunning } from "../../helpers/proc.ts";
import { pollUntilAsync } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The copy's budget: a hanging check is killed here. */
const BUDGET_S = 2;
const RUN_MS = 30_000;

async function lint(check: string) {
  const root = tempDir();
  const started = join(root, "started");
  mkdirSync(join(root, "scripts"));
  const script = readFileSync(join(REPO_ROOT, "scripts/lint.sh"), "utf8").replace(
    /^LINT_BUDGET_S=\d+$/m,
    `LINT_BUDGET_S=${BUDGET_S}`,
  );
  writeFileSync(join(root, "scripts/lint.sh"), script);
  // The fake bun records itself ("pid start-second"), then does what `check` says.
  const bun = join(root, "fake-bun");
  writeFileSync(bun, `#!/bin/sh\necho "$$ $(date +%s)" >> "${started}"\n${check}\n`);
  chmodSync(bun, 0o755);
  const res = await exec({
    cmd: "bash",
    args: [join(root, "scripts/lint.sh")],
    purpose: "test: lint.sh under its budget",
    timeoutMs: RUN_MS,
    cwd: root,
    env: childEnv(tempDir(), { LINT_CHECKS: "test-hygiene", BUN: bun }),
  });
  return { code: res.exitCode, timedOut: res.timedOut, out: res.stdout, started };
}

describe("scripts/lint.sh budget", () => {
  test("every elapsed time and the deadline come from the monotonic clock", () => {
    const script = readFileSync(join(REPO_ROOT, "scripts/lint.sh"), "utf8");
    expect(script).toContain("clock_gettime(CLOCK_MONOTONIC)");
    expect(script).not.toMatch(/Time::HiRes=time\b/);
  });

  test(
    "a check that hangs is killed at the budget with its process tree, and lint fails",
    async () => {
      // hygiene-allow real-deadline: the child hangs until the test or the gate kills it.
      const r = await lint("exec sleep 1000");
      expect(r.timedOut).toBe(false);
      expect(r.out).toContain(`lint FAILED: over its ${BUDGET_S} s budget`);
      expect(r.code).toBe(1);
      const [check] = startedIn(r.started);
      if (check === undefined) throw new Error("the check never started");
      // The killed check is not lint's child: the kernel removes it when it is able to.
      expect(await pollUntilAsync(async () => !(await stillRunning(check)), 20_000)).toBe(true);
    },
    RUN_MS,
  );

  test(
    "a quick check passes, and its time is printed",
    async () => {
      const r = await lint("exit 0");
      expect(r.out).toMatch(/lint times: test-hygiene=[\d.]+s; total [\d.]+s/);
      expect(r.out).toContain("lint passed");
      expect(r.code).toBe(0);
    },
    RUN_MS,
  );
});
