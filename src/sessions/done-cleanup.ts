import { mkdirSync, readdirSync, readlinkSync, realpathSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Clock } from "../core/clock.ts";
import { clockDeadline, settleWithin } from "../core/deadline.ts";
import { acquireLock } from "../core/locks.ts";
import type { Logger } from "../core/log.ts";
import type { SessionRow, Store } from "../core/store.ts";
import { isStartingLocally, refOf } from "./ref.ts";
import { describeSessionError, type SessionRunner } from "./runner.ts";

/** The most time one pass of `cleanDoneUnits` spends on state reads and stops, all rows together. */
const CLEANUP_BUDGET_MS = 30_000;

/** The event that proves a done session's unit ended, written once. */
export const UNIT_STOPPED = "session.done-unit-stopped";
/** The event of one failed cleanup try; the next try starts from the persisted gone row. */
export const UNIT_STOP_FAILED = "session.done-unit-stop-failed";
/** A successful check that found nothing left to stop. */
export const UNIT_CHECKED = "session.done-unit-checked";
const UNIT_RETRY = "session.done-unit-retry";
const MAX_FAILURES = 3;

export type CleanupDeps = {
  readonly store: Store;
  /** The runner for HQ's own sessions (the local machine). */
  readonly runner: SessionRunner;
  /** The runner for a session on another machine; without it such a session is left. */
  readonly runnerFor?: ((machine: string) => SessionRunner) | undefined;
  readonly clock: Clock;
  readonly logger?: Logger | undefined;
  /** The machine name that means "this machine" in a row. */
  readonly hq: string;
  /**
   * Where devd keeps its file locks. With it, a try holds a lock of its own session, so
   * two connections to one database (two processes) never stop one unit twice.
   */
  readonly lockDir?: string | undefined;
  /**
   * The home directory whose `.devd/bin` holds the installed versions. Without it, the
   * old-version cleanup does not run.
   */
  readonly binHome?: string | undefined;
};

export type Cleanup = "cleaned" | "left" | "failed" | "skipped";

/** The tries in flight, by store: a second delivery for a session joins the first. */
const inFlight = new WeakMap<Store, Map<string, Promise<Cleanup>>>();

/** The attempts whose unit was read as ended, by store: a unit cannot start again but by a resume. */
const ended = new WeakMap<Store, Set<string>>();

const attemptKey = (row: SessionRow): string => `${row.session_id}:${since(row)}`;

function since(row: SessionRow): number {
  return row.resumed_at ?? row.started_at;
}

/** True when a stop of this attempt of the session was already proved. */
export function cleaned(row: SessionRow, store: Store): boolean {
  const session = { session: row.session_id };
  const resume = store.eventWhere("session.resume", session, "newest");
  const stop = store.eventWhere([UNIT_STOPPED, UNIT_CHECKED], session, "newest");
  return stop !== null && stop.id > (resume?.id ?? 0) && stop.at >= since(row);
}

function runnerOf(row: SessionRow, deps: CleanupDeps): SessionRunner | null {
  if (row.machine === deps.hq) return deps.runner;
  return deps.runnerFor === undefined ? null : deps.runnerFor(row.machine);
}

/** Writes the failure of a try, unless the session's last failure says the same: a retry loop stays quiet. */
function fail(row: SessionRow, reason: string, deps: CleanupDeps): "failed" {
  const last = deps.store.eventWhere(UNIT_STOP_FAILED, { session: row.session_id }, "newest");
  if (last !== null && last.at >= since(row) && last.data.reason === reason) return "failed";
  deps.store.appendEvent(UNIT_STOP_FAILED, {
    session: row.session_id,
    machine: row.machine,
    card: row.card_id,
    reason,
  });
  return "failed";
}

type Alive =
  | { readonly ok: true; readonly active: boolean }
  | { readonly ok: false; reason: string };

async function read(
  row: SessionRow,
  runner: SessionRunner,
  deadline: ReturnType<typeof clockDeadline>,
  deps: CleanupDeps,
): Promise<Alive> {
  const seen = await settleWithin(deps.clock, deadline.remainingMs(), (signal) =>
    runner.status(refOf(row), { timeoutMs: deadline.remainingMs(), signal }),
  );
  if (!seen.done) return { ok: false, reason: "the state read did not answer in time" };
  if (!seen.value.ok) return { ok: false, reason: describeSessionError(seen.value.error) };
  // Only `stopped` proves the unit ended; `no-pane` is an active unit and goes to `stop`.
  return { ok: true, active: seen.value.value !== "stopped" };
}

type Stopped =
  | { readonly ok: true; readonly outcome: string }
  | { readonly ok: false; reason: string };

/**
 * One stop call, awaited to its end. It is bounded by the runner's own timeout, and the
 * lock and the in-flight entry stay until it settles, so no second stop can start while
 * this one is still running.
 */
async function stopOnce(row: SessionRow, runner: SessionRunner): Promise<Stopped> {
  try {
    const res = await runner.stop(refOf(row));
    if (!res.ok) return { ok: false, reason: describeSessionError(res.error) };
    return { ok: true, outcome: res.value };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * The stored row when it is still the same attempt of a gone session that ended as done,
 * else null: a session resumed since the row was read is running again and is not touched.
 */
function current(row: SessionRow, deps: CleanupDeps): SessionRow | null {
  const now = deps.store.getSession(row.session_id);
  if (now === null || now.status !== "gone") return null;
  // A launch in flight is not cleaned up: its own start records the row or stops it.
  if (isStartingLocally(now, deps.clock.now())) return null;
  return since(now) === since(row) && now.handle === row.handle ? now : null;
}

/** The one stop event of a proved cleanup; `killed` counts the processes the sweep killed. */
function stoppedEvent(row: SessionRow, killed: number, deps: CleanupDeps): "cleaned" {
  deps.store.appendEvent(UNIT_STOPPED, {
    session: row.session_id,
    machine: row.machine,
    card: row.card_id,
    ...(killed > 0 ? { killed } : {}),
  });
  return "cleaned";
}

/** Kills what the ended unit left; one event when the stop or the kill did something. */
async function sweepLeft(
  row: SessionRow,
  runner: SessionRunner,
  deps: CleanupDeps,
  stopDidWork: boolean,
): Promise<Cleanup> {
  if (runner.sweep === undefined) return stopDidWork ? stoppedEvent(row, 0, deps) : "left";
  const swept = await runner.sweep(refOf(row));
  if (!swept.ok) return fail(row, describeSessionError(swept.error), deps);
  if (!stopDidWork && swept.value === 0) {
    if (current(row, deps) === null) return "skipped";
    deps.store.appendEvent(UNIT_CHECKED, { session: row.session_id, machine: row.machine });
    return "left";
  }
  return stoppedEvent(row, swept.value, deps);
}

async function attempt(
  row: SessionRow,
  deadline: ReturnType<typeof clockDeadline>,
  deps: CleanupDeps,
): Promise<Cleanup> {
  if (row.machine !== deps.hq && deps.store.getMachinePower(row.machine)?.state === "stopped")
    return "skipped";
  const runner = runnerOf(row, deps);
  if (runner === null) return "skipped";
  try {
    const first = await read(row, runner, deadline, deps);
    if (!first.ok) return fail(row, first.reason, deps);
    // A unit that ended may have left processes: they are killed and counted as one stop.
    if (!first.active) return sweepLeft(row, runner, deps, false);
    // The read took time: a resume since then makes the unit a live session's.
    if (current(row, deps) === null) return "skipped";
    const stopped = await stopOnce(row, runner);
    const after = await read(row, runner, deadline, deps);
    if (!after.ok) return fail(row, after.reason, deps);
    if (after.active)
      return fail(
        row,
        stopped.ok ? "the stop succeeded but the unit is still active" : stopped.reason,
        deps,
      );
    // A unit that ended before the stop reaches it is cleaned up with no event of its own.
    return sweepLeft(row, runner, deps, stopped.ok && stopped.outcome === "stopped");
  } catch (e) {
    return fail(row, e instanceof Error ? e.message : String(e), deps);
  }
}

/** Counts and records failed tries under the same lock as the cleanup itself. */
async function retrying(
  row: SessionRow,
  deadline: ReturnType<typeof clockDeadline>,
  deps: CleanupDeps,
): Promise<Cleanup> {
  const power = deps.store.getMachinePower(row.machine);
  if (row.machine !== deps.hq && power?.state === "stopped") return "skipped";
  const events = deps.store.sessionEvents(row.session_id);
  const lastResume = events.findLastIndex((event) => event.kind === "session.resume");
  const failures = events
    .slice(lastResume + 1)
    .filter(
      (event) =>
        event.kind === UNIT_RETRY &&
        event.data.attempt === since(row) &&
        event.data.powerChangedAt === (power?.changed_at ?? null),
    ).length;
  if (failures >= MAX_FAILURES) return "skipped";
  const result = await attempt(row, deadline, deps);
  if (result === "failed") {
    deps.store.appendEvent(UNIT_RETRY, {
      session: row.session_id,
      attempt: since(row),
      powerChangedAt: power?.changed_at ?? null,
    });
    if (failures + 1 === MAX_FAILURES)
      deps.logger?.log({
        kind: "message",
        level: "warn",
        text: `done cleanup: ${row.session_id} failed ${MAX_FAILURES} times; retry after the machine power changes or the session resumes`,
      });
  }
  return result;
}

/** Runs `attempt` under the session's own file lock, when the deps name a lock directory. */
async function locked(
  row: SessionRow,
  deadline: ReturnType<typeof clockDeadline>,
  deps: CleanupDeps,
): Promise<Cleanup> {
  if (deps.lockDir === undefined) return retrying(row, deadline, deps);
  mkdirSync(deps.lockDir, { recursive: true });
  const lock = await acquireLock(
    join(deps.lockDir, `done-unit-${row.session_id}.lock`),
    { timeoutMs: deadline.remainingMs() },
    { clock: deps.clock },
  );
  // A peer that holds the lock for the whole budget is stopping the unit.
  if (!lock.ok) return "skipped";
  try {
    // The peer may have finished while this try waited.
    const now = current(row, deps);
    if (now === null || cleaned(now, deps.store)) return "skipped";
    return await retrying(now, deadline, deps);
  } finally {
    lock.value.release();
  }
}

/**
 * Stops the unit of a session that ended as done, once. A delivery joins a try in flight
 * and does nothing after a proved stop; after a failed try it tries again. Only a gone row
 * with exit reason `done` is touched, and its unit is named by the whole session id.
 */
export function cleanDoneUnit(
  sessionId: string,
  deps: CleanupDeps,
  deadline: ReturnType<typeof clockDeadline> = clockDeadline(deps.clock, CLEANUP_BUDGET_MS),
): Promise<Cleanup> {
  const row = deps.store.getSession(sessionId);
  if (row === null || row.status !== "gone" || isStartingLocally(row, deps.clock.now()))
    return Promise.resolve("skipped");
  if (row.machine !== deps.hq && deps.store.getMachinePower(row.machine)?.state === "stopped")
    return Promise.resolve("skipped");
  const mine = inFlight.get(deps.store) ?? new Map<string, Promise<Cleanup>>();
  inFlight.set(deps.store, mine);
  const running = mine.get(sessionId);
  if (running !== undefined) return running;
  const seen = ended.get(deps.store) ?? new Set<string>();
  ended.set(deps.store, seen);
  if (cleaned(row, deps.store) || seen.has(attemptKey(row))) return Promise.resolve("skipped");
  const started = locked(row, deadline, deps)
    .then((result) => {
      if (result === "left") seen.add(attemptKey(row));
      return result;
    })
    .finally(() => mine.delete(sessionId));
  mine.set(sessionId, started);
  return started;
}

const VERSION_DIR = /^\d+\.\d+\.\d+$/;
/** Old versions kept besides the linked one. */
const KEEP_OLD = 2;

function compareVersions(a: string, b: string): number {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}

/** The version the `~/.local/bin/devd` link points to, or null when it cannot be read. */
function linkedVersion(home: string, binDir: string): string | null {
  const link = join(home, ".local", "bin", "devd");
  let target: string;
  let root: string;
  try {
    target = realpathSync(resolve(dirname(link), readlinkSync(link)));
    root = realpathSync(binDir);
  } catch {
    return null;
  }
  if (dirname(dirname(target)) !== root) return null;
  const version = dirname(target).slice(root.length + 1);
  return VERSION_DIR.test(version) ? version : null;
}

/**
 * Removes the version directories under `~/.devd/bin` but the linked one, the versions of
 * live sessions and the two newest others. Touches nothing when the link cannot be read.
 */
function cleanOldVersions(home: string, store: Store): void {
  const binDir = join(home, ".devd", "bin");
  const current = linkedVersion(home, binDir);
  if (current === null) return;
  const versions = readdirSync(binDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && VERSION_DIR.test(d.name))
    .map((d) => d.name);
  const keep = new Set<string>([current]);
  for (const row of store.liveSessions()) {
    // The version a live session runs is the one of its latest launch or resume.
    const version = store.listSegments(row.session_id).at(-1)?.devd_version;
    if (version) keep.add(version);
  }
  const others = versions.filter((v) => v !== current).sort(compareVersions);
  for (const v of others.slice(-KEEP_OLD)) keep.add(v);
  for (const v of versions)
    if (!keep.has(v)) rmSync(join(binDir, v), { recursive: true, force: true });
}

/**
 * Runs `cleanDoneUnit` for every gone session that ended as done, the newest first, within
 * one budget; never throws. No age limit: a row stays a candidate until its unit is proved ended.
 */
export async function cleanDoneUnits(deps: CleanupDeps): Promise<void> {
  try {
    if (deps.binHome !== undefined) cleanOldVersions(deps.binHome, deps.store);
  } catch (e) {
    deps.logger?.log({
      kind: "message",
      level: "warn",
      text: `old version cleanup: ${e instanceof Error ? e.message : String(e)}`,
    });
  }
  const deadline = clockDeadline(deps.clock, CLEANUP_BUDGET_MS);
  try {
    for (const row of deps.store.listSessions().reverse()) {
      if (row.status !== "gone") continue;
      if (deadline.expired()) return;
      await cleanDoneUnit(row.session_id, deps, deadline);
    }
  } catch (e) {
    deps.logger?.log({
      kind: "message",
      level: "warn",
      text: `done cleanup: ${e instanceof Error ? e.message : String(e)}`,
    });
  }
}
