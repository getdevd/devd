/**
 * Starts several real worker processes and releases them at the same moment, so a
 * test can make them contend for one resource. No sleeps: the workers and the parent
 * busy-wait on files, bounded by a wall-clock deadline from the system clock.
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Clock, systemClock } from "../../src/core/clock.ts";
import { MemoryLogger } from "../../src/core/log.ts";
import { type RunOutput, run } from "../../src/core/run.ts";
import { childEnv, recordChild } from "./env.ts";
import { killGroupQuietly } from "./proc.ts";

/** Every real child here: the controlled environment, with a HOME that does not exist. */
const CHILD_ENV = childEnv("/nonexistent/devd-test-home");

/** The real clock, for a worker process that runs real children. */
export const realClock: Clock = systemClock;

/** Called by a worker: signal ready, then spin until the parent says go. */
export function awaitStart(barrierDir: string, name: string): void {
  writeFileSync(join(barrierDir, `ready-${name}`), "");
  const go = join(barrierDir, "go");
  const deadline = systemClock.now() + START_WAIT_MS;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  while (!existsSync(go)) {
    if (systemClock.now() > deadline) throw new Error("the start signal never came");
    // Sleep a few ms instead of spinning, so the other workers can start under load.
    Atomics.wait(pause, 0, 0, 5);
  }
}

const START_WAIT_MS = 120_000;

/**
 * Keeps a worker process alive until the test kills it, without a timer: an idle
 * listening socket holds the event loop open.
 */
export function parkUntilKilled(): void {
  Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
}

/** Yields one event-loop turn (no timer, so no sleep). */
export function turn(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

/** Sleeps 5 ms: the parent waits without spinning, and the children's pipes still drain. */
export function nap(): Promise<void> {
  return systemClock.sleep(5);
}

/**
 * Resolves or rejects as `p` does; otherwise rejects after `ms` real milliseconds with
 * "<name> did not finish within <ms> ms". The timer is cancelled once `p` settles.
 */
export function withDeadline<T>(name: string, p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cancel = systemClock.timer(ms, () => {
      reject(new Error(`${name} did not finish within ${ms} ms`));
    });
    p.then(
      (v) => {
        cancel();
        resolve(v);
      },
      (e) => {
        cancel();
        reject(e);
      },
    );
  });
}

/**
 * Waits until `file` exists. Bounded by its own deadline on the real
 * clock (this helper is allowlisted for it); naps 5 ms between looks.
 */
export async function waitForFile(file: string, timeoutMs = 30_000): Promise<void> {
  const deadline = systemClock.now() + timeoutMs;
  while (!existsSync(file)) {
    if (systemClock.now() > deadline) throw new Error(`${file} never appeared`);
    await nap();
  }
}

/**
 * The most workers one race may start. With the test runner's own short-lived children
 * this keeps a run within 8 processes at once (the harness's limit), even on a loaded
 * machine where every worker is alive at the same moment.
 */
export const MAX_WORKERS = 6;

/**
 * Runs `script` once per entry in `argsList` (each gets the barrier dir and its index
 * first), waits until all are ready, releases them together and returns every result.
 * `afterGo` runs right after the release, alongside the workers, with each worker's pid
 * (by index) and a probe that turns true once every worker has exited.
 */
export async function raceWorkers(
  script: string,
  argsList: readonly (readonly string[])[],
  barrierDir: string,
  afterGo: (pids: readonly number[], finished: () => boolean) => Promise<void> = async () => {},
  timeoutMs = 60_000,
): Promise<RunOutput[]> {
  if (argsList.length > MAX_WORKERS) {
    throw new Error(`a race starts at most ${MAX_WORKERS} workers, not ${argsList.length}`);
  }
  mkdirSync(barrierDir, { recursive: true });
  // The real clock, so a hung worker is killed at the timeout.
  const clock = systemClock;
  const pids: number[] = argsList.map(() => 0);
  // A worker whose run has ended is reaped, so its pid may be reused: never kill it.
  const exited: boolean[] = argsList.map(() => false);
  const runs = argsList.map((args, i) =>
    run(
      {
        cmd: process.execPath,
        args: [script, barrierDir, String(i), ...args],
        purpose: "test: race worker",
        timeoutMs,
        env: CHILD_ENV,
      },
      {
        clock,
        logger: new MemoryLogger(clock),
        onSpawn: (pid) => {
          pids[i] = pid;
          recordChild(pid);
        },
      },
    ).finally(() => {
      exited[i] = true;
    }),
  );
  const deadline = systemClock.now() + timeoutMs;
  const ready = () => readdirSync(barrierDir).filter((f) => f.startsWith("ready-")).length;
  let done = false;
  const all = Promise.all(runs).finally(() => {
    done = true;
  });
  let results: Awaited<typeof all>;
  try {
    while (ready() < argsList.length && systemClock.now() < deadline) {
      // Nap instead of spinning; the event loop still drains the children's output pipes.
      await nap();
    }
    if (ready() < argsList.length) throw new Error("not every worker became ready in time");
    writeFileSync(join(barrierDir, "go"), "");
    await afterGo(pids, () => done);
    results = await all;
  } finally {
    // On any failure, no worker may outlive the race.
    for (const [i, pid] of pids.entries()) if (pid > 0 && !exited[i]) killGroupQuietly(pid);
    await all;
  }
  return results.map((res) => {
    if (!res.ok) throw new Error(`could not start a worker: ${res.error.kind}`);
    return res.value;
  });
}

/** Polls `pred` every 25 ms until it holds or `totalMs` of real time passes; returns its last value. */
export async function pollUntil(pred: () => boolean, totalMs: number): Promise<boolean> {
  const deadline = systemClock.now() + totalMs;
  while (!pred() && systemClock.now() < deadline) await systemClock.sleep(25);
  return pred();
}

/** The real clock, with `onSleep` called at each sleep: a poller shows itself by sleeping. */
export function observedClock(onSleep: () => void): Clock {
  return {
    ...systemClock,
    sleep: (ms) => {
      onSleep();
      return systemClock.sleep(ms);
    },
  };
}

/**
 * A clock whose time never moves, so no deadline counted on it can expire. `sleep` calls
 * `onSleep`, then ends after a short real nap, so a poller on it still takes its turns.
 * A test uses it where a wait is polled and only the other side's progress ends it.
 */
export function frozenClock(onSleep: () => void = () => {}): Clock {
  return {
    now: () => 0,
    sleep: () => {
      onSleep();
      return nap();
    },
    timer: () => () => {},
  };
}

/** Like `pollUntil`, for an async predicate. */
export async function pollUntilAsync(
  pred: () => Promise<boolean>,
  totalMs: number,
): Promise<boolean> {
  const deadline = systemClock.now() + totalMs;
  while (!(await pred()) && systemClock.now() < deadline) await systemClock.sleep(25);
  return pred();
}

/** Wraps the real clock's `timer`: counts the timers made, fired and cancelled. */
export function spyOnTimers() {
  const real = systemClock.timer;
  const seen = { made: 0, fired: 0, cancelled: 0 };
  systemClock.timer = (ms, fn) => {
    seen.made++;
    const cancel = real(ms, () => {
      seen.fired++;
      fn();
    });
    return () => {
      seen.cancelled++;
      cancel();
    };
  };
  return {
    seen,
    restore: () => {
      systemClock.timer = real;
    },
  };
}

/** Replaces the real clock's `sleep` with one that records its argument and waits for `release`. */
export function spyOnSleep() {
  const real = systemClock.sleep;
  const calls: number[] = [];
  let release = () => {};
  systemClock.sleep = (ms) => {
    calls.push(ms);
    return new Promise<void>((resolve) => {
      release = resolve;
    });
  };
  return {
    calls,
    release: () => release(),
    restore: () => {
      systemClock.sleep = real;
    },
  };
}
