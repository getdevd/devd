import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "../core/clock.ts";
import type { Config } from "../core/config.ts";
import { clockDeadline } from "../core/deadline.ts";
import { acquireLock } from "../core/locks.ts";
import type { Store } from "../core/store.ts";
import { loginLost, recordLogin } from "../machines/health.ts";
import type { WorkerClient } from "../remote/worker.ts";
import { REMOTE_READ_MS } from "../sessions/lifecycle.ts";
import { type MachineDeps, toolReport } from "../sessions/machine.ts";

const INTERVAL_MS = 3_600_000;
const PROBE_DEADLINE_MS = 5_000;

/** The total time one login check spends on the machines of a pass; the rest wait for the next one. */
export const LOGIN_TOTAL_MS = 4_000;
const HQ = "hq";

export type LoginCheckDeps = {
  readonly store: Store;
  readonly clock: Clock;
  readonly config: Pick<Config, "machines">;
  readonly machine: MachineDeps;
  readonly worker: WorkerClient;
  readonly lockDir: string;
  readonly warn: (line: string) => void;
};

type Result = "logged-in" | "logged-out" | "failed";

/** The machines to check: HQ, and each other machine that is running or has no power state. */
function machinesToCheck(deps: LoginCheckDeps): string[] {
  const others = Object.keys(deps.config.machines ?? {}).filter(
    (m) =>
      m !== HQ &&
      deps.store.getMachinePower(m)?.state !== "stopped" &&
      deps.store.getMachinePower(m)?.state !== "stopping",
  );
  return [HQ, ...others];
}

/** True or false for the login, or null (after a warning) when it could not be read. */
async function readLogin(
  deps: LoginCheckDeps,
  machine: string,
  total: ReturnType<typeof clockDeadline>,
): Promise<boolean | null> {
  if (machine === HQ) {
    const probed = await clockDeadline(deps.clock, PROBE_DEADLINE_MS).within(
      toolReport(deps.machine),
    );
    if (!probed.done) {
      deps.warn(`login check: ${machine}: no answer within ${PROBE_DEADLINE_MS / 1000} s`);
      return null;
    }
    return probed.value.loggedIn;
  }
  // A machine that does not answer is cut at the remote read limit, not at the worker's own.
  const ms = Math.min(REMOTE_READ_MS, total.remainingMs());
  const read = await clockDeadline(deps.clock, ms).within(deps.worker.login(machine, ms));
  if (!read.done) {
    deps.warn(`login check: ${machine}: no answer within ${ms / 1000} s`);
    return null;
  }
  const res = read.value;
  if (!res.ok) {
    deps.warn(`login check: ${machine}: ${res.error.kind}: ${res.error.detail}`);
    return null;
  }
  return res.value.logged_in;
}

/** The machines the last check left unchecked, from its event. */
function skippedOf(last: { readonly data: Record<string, unknown> } | null): string[] {
  const skipped = last?.data.skipped;
  return Array.isArray(skipped) ? skipped.filter((m): m is string => typeof m === "string") : [];
}

const outOfTime = (machine: string, total: ReturnType<typeof clockDeadline>): boolean =>
  machine !== HQ && total.expired();

/** One machine's check, tell and records; a throw is a warning and a failed result. */
async function checkOne(
  deps: LoginCheckDeps,
  machine: string,
  total: ReturnType<typeof clockDeadline>,
): Promise<Result> {
  try {
    const loggedIn = await readLogin(deps, machine, total);
    if (loggedIn === null) return "failed";
    recordLogin(deps.store, machine, loggedIn);
    return loggedIn ? "logged-in" : "logged-out";
  } catch (e) {
    deps.warn(`login check: ${machine}: ${e instanceof Error ? e.message : String(e)}`);
    return "failed";
  }
}

/**
 * Whether the hourly check is due, the machines the last one left unchecked, and the running
 * workers with the flag: those are read on each pass, so a worker gets work soon after its login.
 */
function whatIsDue(
  deps: LoginCheckDeps,
  last: (Parameters<typeof skippedOf>[0] & { at: number }) | null,
) {
  const left = skippedOf(last);
  const flagged = machinesToCheck(deps).filter((m) => m !== HQ && loginLost(deps.store, m));
  const due = last === null || left.length > 0 || deps.clock.now() - last.at >= INTERVAL_MS;
  return { due, left, order: due ? machinesToCheck(deps) : flagged };
}

/**
 * Once an hour, checks the Claude login of HQ and of each running worker. The owner gets one
 * tell per machine and outage. A check that cannot run is a warning, never a login failure.
 */
export async function checkLogins(deps: LoginCheckDeps): Promise<void> {
  const { store, clock, warn } = deps;
  mkdirSync(deps.lockDir, { recursive: true });
  const lock = await acquireLock(
    join(deps.lockDir, "login-check.lock"),
    { timeoutMs: 0 },
    { clock, label: "login-check" },
  );
  if (!lock.ok) return;
  try {
    const last = store.newestEventOfKind("login.check");
    // A check that left machines unchecked is not complete: the next poll runs it again,
    // and those machines go first.
    const { due, left, order } = whatIsDue(deps, last);
    if (order.length === 0) return;
    const results: Record<string, Result> = {};
    const skipped: string[] = [];
    // HQ has its own 30 s probe limit; the total counts the other machines only.
    let total = clockDeadline(clock, LOGIN_TOTAL_MS);
    order.sort(
      (a, b) =>
        Number(a === HQ ? 0 : 1) - Number(b === HQ ? 0 : 1) ||
        Number(left.includes(b)) - Number(left.includes(a)),
    );
    for (const machine of order) {
      // A pass for the flagged workers alone gives each its own budget, so none is left out.
      if (!due) total = clockDeadline(clock, LOGIN_TOTAL_MS);
      if (outOfTime(machine, total)) {
        skipped.push(machine);
        continue;
      }
      results[machine] = await checkOne(deps, machine, total);
      if (machine === HQ) total = clockDeadline(clock, LOGIN_TOTAL_MS);
    }
    // A pass for the flagged workers alone leaves the hourly clock as it was.
    if (!due) return;
    try {
      store.appendEvent("login.check", skipped.length === 0 ? { results } : { results, skipped });
    } catch (e) {
      warn(`login check: not recorded: ${e instanceof Error ? e.message : String(e)}`);
    }
  } finally {
    lock.value.release();
  }
}
