import { chmodSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { systemClock } from "../../src/core/clock.ts";
import { MemoryLogger } from "../../src/core/log.ts";
import { type RunOutput, type RunRequest, run } from "../../src/core/run.ts";
import { recordChild } from "./env.ts";

export { PKG_VERSION, REPO_ROOT } from "./paths.ts";

/**
 * Runs a real process; a start failure is a test bug, so it throws. The real clock
 * enforces the timeout, so a hung child fails the test at its timeout. Aborting `signal`
 * kills the child's process group.
 */
export async function exec(req: RunRequest, signal?: AbortSignal): Promise<RunOutput> {
  const clock = systemClock;
  // hygiene-allow no-timeout: the shared helper; RunRequest requires timeoutMs and run() refuses a call without one.
  const res = await run(req, {
    clock,
    logger: new MemoryLogger(clock),
    onSpawn: recordChild,
    ...(signal === undefined ? {} : { signal }),
  });
  if (!res.ok) throw new Error(`could not start ${req.cmd}: ${res.error.kind}`);
  return res.value;
}

/** A real process a test can cancel: `done` settles when it exits, `cancel` kills its whole group. */
export type Held = {
  readonly done: Promise<RunOutput>;
  /**
   * Kills the process group through run(), which owns the child, and resolves once the
   * process is reaped. After the process has ended it signals nothing.
   */
  readonly cancel: () => Promise<void>;
  /** The child's pid; `null` until it has started. */
  readonly pid: () => number | null;
};

/** Like `exec`, but returns at once so the test can act while the process runs and cancel it. */
export function execHeld(req: RunRequest): Held {
  const clock = systemClock;
  const abort = new AbortController();
  let childPid: number | null = null;
  // hygiene-allow no-timeout: the shared helper; RunRequest requires timeoutMs and run() refuses a call without one.
  const done = run(req, {
    clock,
    logger: new MemoryLogger(clock),
    onSpawn: (pid) => {
      childPid = pid;
      recordChild(pid);
    },
    signal: abort.signal,
  }).then((res) => {
    if (!res.ok) throw new Error(`could not start ${req.cmd}: ${res.error.kind}`);
    return res.value;
  });
  const cancel = async () => {
    abort.abort();
    await Promise.allSettled([done]);
  };
  return { done, cancel, pid: () => childPid };
}

/**
 * The devd binary the gate built for this run, read from DEVD_TEST_BINARY. There is no
 * fallback: a run outside the gate, or a path with no file, is an error.
 */
export function buildHostBinary(): Promise<string> {
  const path = process.env.DEVD_TEST_BINARY;
  if (path === undefined || path === "" || !existsSync(path)) {
    return Promise.reject(
      new Error(
        "DEVD_TEST_BINARY names no file: run the integration tests through `bun run test:gate`",
      ),
    );
  }
  return Promise.resolve(path);
}

/**
 * Writes stub executables. Each stub records that it was started by creating
 * `<markerDir>/<name>.ran`, so a test can prove a command was never started. A stub answers
 * `--version` with a version and leaves no marker: devd probes every tool that way.
 */
export function writeStubs(binDir: string, names: readonly string[], markerDir: string): void {
  mkdirSync(binDir, { recursive: true });
  for (const name of names) {
    const path = join(binDir, name);
    writeFileSync(
      path,
      `#!/bin/sh\n[ "$1" = --version ] && { echo 1.0.0; exit 0; }\n: > "${markerDir}/${name}.ran"\nexit 0\n`,
    );
    chmodSync(path, 0o755);
  }
}

export function linkInto(binDir: string, name: string, target: string): void {
  mkdirSync(binDir, { recursive: true });
  symlinkSync(target, join(binDir, name));
}
