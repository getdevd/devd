/**
 * The JobGroup the lint fixtures use: stopping it kills the children its jobs started
 * (a shell and the process it left running), settles every job and leaves nothing alive.
 */
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { killOwnedGroup, type Started, stillRunning } from "../../helpers/proc.ts";
import { pollUntilAsync, realClock, withDeadline } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** How long `stop()` and the death of the children may take. */
const STOP_MS = 2_000;
/** The longest the shell may take to write both pid files, and to show in `ps`. */
const READY_MS = 5_000;
/**
 * The failure path: both readiness waits, stop(), the wait for death and the cleanup.
 * The manifest budget for this file is larger than this.
 */
const TEST_MS = 20_000;

/**
 * A new JobGroup, loaded inside the test: a base without the helper fails by this
 * assertion, not by a load error that hides every test of the file.
 */
async function newGroup() {
  const mod = await import("../../helpers/fixture-repo.ts");
  expect(mod.JobGroup).toBeDefined();
  return new mod.JobGroup();
}

/** The pid a file holds once the shell has written it, or null before that. */
function pidIn(file: string): number | null {
  if (!existsSync(file)) return null;
  const n = Number(readFileSync(file, "utf8").trim());
  return Number.isInteger(n) && n > 0 ? n : null;
}

test(
  "stop() kills the shell and its descendant, resolves and leaves no job alive",
  async () => {
    const dir = tempDir("devd-job-group-");
    const sleeperFile = join(dir, "sleeper.pid");
    const shellFile = join(dir, "shell.pid");
    const group = await newGroup();
    // The test's own cancel, apart from the group: the cleanup below works with any pid file state.
    const own = new AbortController();
    const job = group.start((signal) =>
      exec(
        {
          cmd: "sh",
          // hygiene-allow real-deadline: the child hangs until the test or the gate kills it.
          args: ["-c", `sleep 30 & echo $! > ${sleeperFile}; echo $$ > ${shellFile}; wait`],
          purpose: "test: a job that leaves a descendant",
          // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
          timeoutMs: 60_000,
          env: childEnv("/nonexistent/devd-test-home"),
        },
        AbortSignal.any([signal, own.signal]),
      ),
    );
    try {
      expect(group.alive()).toBe(1);

      // The readiness handshake: both pid files exist, so both processes are running.
      const ready = await pollUntilAsync(
        async () => pidIn(sleeperFile) !== null && pidIn(shellFile) !== null,
        READY_MS,
      );
      expect(ready).toBe(true);
      const startedS = Math.floor(realClock.now() / 1000);
      const pids: Started[] = [pidIn(shellFile), pidIn(sleeperFile)].map((pid) => ({
        pid: pid ?? 0,
        startedS,
      }));
      expect(pids.every((p) => p.pid > 0)).toBe(true);
      // Both are running before stop() (a poll: `ps` may lag a just-started process).
      const running = await pollUntilAsync(
        async () => (await Promise.all(pids.map(stillRunning))).every(Boolean),
        READY_MS,
      );
      expect(running).toBe(true);

      await withDeadline("stop()", group.stop(), STOP_MS);
      const gone = await pollUntilAsync(
        async () => !(await Promise.all(pids.map(stillRunning))).some(Boolean),
        STOP_MS,
      );
      expect(gone).toBe(true);
      expect(group.alive()).toBe(0);
      // The job settled, killed: it did not exit cleanly.
      const res = await job;
      expect(res.exitCode).not.toBe(0);
    } finally {
      // Independent of the group: a broken stop() still leaves no process behind.
      own.abort();
      const shell = pidIn(shellFile);
      if (shell !== null) await killOwnedGroup(shell, shellFile);
      await Promise.allSettled([job]);
    }
  },
  TEST_MS,
);

test("a job started after stop() settles at once and does not run", async () => {
  const group = await newGroup();
  await group.stop();
  let ran = false;
  const late = group.start(async () => {
    ran = true;
  });
  await expect(withDeadline("the late job", late, STOP_MS)).rejects.toThrow("stopped");
  expect(ran).toBe(false);
  expect(group.alive()).toBe(0);
});
