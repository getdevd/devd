import { readFileSync } from "node:fs";
import { currentCallScope, inCallScope } from "../core/call-scope.ts";
import type { Clock } from "../core/clock.ts";
import type { Lock, LockError } from "../core/locks.ts";
import type { Result } from "../core/result.ts";

/** Every repo on a machine shares one gate: the test work of the machine runs one at a time. */
export function gateKey(..._ignored: readonly string[]): string {
  return "machine";
}

/** The longest a run waits for the gate, whatever the holder's own limit is. */
export const GATE_WAIT_CAP_MS = 2 * 60 * 60 * 1000;

/** Extra time a waiter gives a holder past its hold limit, for the holder to stop and release. */
export const GATE_GRACE_MS = 60_000;

/** The hold limit is 1.5 times the summed command timeouts of the stage. */
export function gateLimitMs(budgetMs: number): number {
  return Math.ceil(1.5 * budgetMs);
}

type Options = {
  readonly clock: Clock;
  readonly limitMs: number;
  readonly acquire: () => Promise<Result<Lock, LockError>>;
  readonly notice: (line: string) => void;
  readonly onTimeout: () => Promise<void>;
  /** Live admission time, outside the run budget. */
  readonly excludedMs?: () => number;
};

/**
 * The holder owns every child through run()'s call scope. Expiry aborts (kills) all
 * owned process groups; release follows work's completion/reaping, never the timer.
 * Acquisition happens before the timer, so lock waiting cannot consume run time.
 */
export async function timedGate<T, U>(
  options: Options,
  work: () => Promise<T>,
  settle: (value: T, expired: boolean, waitMs: number) => Promise<U>,
): Promise<
  | { readonly ok: false; readonly error: LockError }
  | { readonly ok: true; readonly value: U; readonly expired: boolean; readonly waitMs: number }
> {
  const { clock, limitMs } = options;
  const waitStarted = clock.now();
  const held = await options.acquire();
  if (!held.ok) {
    if (held.error.kind === "held") await options.onTimeout();
    return held;
  }
  const waitMs = clock.now() - waitStarted;
  const controller = new AbortController();
  const parent = currentCallScope()?.signal;
  const signal =
    parent === undefined ? controller.signal : AbortSignal.any([parent, controller.signal]);
  let expired = false;
  const started = clock.now();
  let cancel = () => {};
  const checkDeadline = () => {
    const excluded = Math.max(0, options.excludedMs?.() ?? 0);
    const remaining = limitMs - (clock.now() - started - excluded);
    if (remaining > 0) {
      cancel = clock.timer(remaining, checkDeadline);
      return;
    }
    expired = true;
    try {
      options.notice(
        `devd verify: gate holder exceeded ${limitMs} ms; killing its test processes\n`,
      );
    } finally {
      controller.abort();
    }
  };
  cancel = clock.timer(limitMs, checkDeadline);
  try {
    const value = await inCallScope({ signal, label: "verify gate holder", limitMs }, work);
    cancel();
    return { ok: true, value: await settle(value, expired, waitMs), expired, waitMs };
  } finally {
    cancel();
    held.value.release();
  }
}

/** A test command reports admission live so a long wait cannot expire the holder. */
export function admissionWaitMs(path: string, started: number | null, now: number): number {
  if (started === null) return 0;
  try {
    const [state, ms] = readFileSync(path, "utf8").trim().split("\t");
    if (state === "waiting") return Math.max(0, now - started);
    const elapsed = Number(ms);
    return state === "done" && Number.isFinite(elapsed) && elapsed > 0 ? elapsed : 0;
  } catch {
    return 0;
  }
}
