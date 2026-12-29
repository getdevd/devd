import type { Clock } from "../core/clock.ts";
import { HQ_MACHINE } from "../core/config.ts";
import { clockDeadline, settleWithin } from "../core/deadline.ts";
import type { Logger } from "../core/log.ts";
import type { SessionRow, Store } from "../core/store.ts";
import { freshRead } from "../remote/pass-reads.ts";
import { cleanEnds } from "./clean-end.ts";
import { cleanDoneUnits } from "./done-cleanup.ts";
import { captureEndedPane } from "./ended-pane.ts";
import { isPendingRemoteStart, isStartingLocally, statusRefOf } from "./ref.ts";
import { describeSessionError, type SessionRunner } from "./runner.ts";

/** The least time between the two unit reads that mark a session gone. */
export const GONE_CONFIRM_MS = 5_000;

/** Time for the two reads themselves, on top of the wait between them. */
const READ_ALLOWANCE_MS = 30_000;

/** The pass budget of a caller: the confirm wait plus the time of both reads. */
export const GONE_PASS_BUDGET_MS = GONE_CONFIRM_MS + 2 * READ_ALLOWANCE_MS;

/** Stops a clock that never moves from holding the wait for ever. */
const MAX_WAITS = 3;

export type GoneDeps = {
  readonly runner: SessionRunner;
  /** The runner for a session on another machine; without it such a session is not cleaned up. */
  readonly runnerFor?: ((machine: string) => SessionRunner) | undefined;
  /** Where devd keeps its file locks; the done cleanup locks each session there. */
  readonly lockDir?: string | undefined;
  /** The recorded power state of a machine; a machine recorded `stopped` runs no session. */
  readonly powerOf?: ((machine: string) => string | undefined) | undefined;
  readonly abandoned?: (() => boolean) | undefined;
  /** Store no failed read as unreachable; a good read still clears an unreachable row. */
  readonly skipReadNotes?: boolean | undefined;
  /** Skip unrelated done-unit cleanup when checking a single machine. */
  readonly skipDoneCleanup?: boolean | undefined;
  /** Names the devd home that keeps the saved panes; the process environment when unset. */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly clock: Clock;
  readonly logger: Logger;
};

/** `gone` holds the rows whose unit was read as ended twice; a failed pass has none. */
export type GonePass =
  | { readonly ok: true; readonly gone: readonly SessionRow[] }
  | { readonly ok: false; readonly why: string };

type Read = "ended" | "alive" | "unknown";

/** What one pass read of a row's unit: the error text of a read that failed, or null. */
export type ReadNote = {
  readonly row: SessionRow;
  readonly error: string | null;
  readonly noPane?: boolean;
  readonly stoppedPower?: boolean;
};

function warn(logger: Logger, text: string): void {
  logger.log({ kind: "message", level: "warn", text });
}

/**
 * Finds the rows whose unit has ended. A row counts only when two reads of its unit, at
 * least `GONE_CONFIRM_MS` apart, both prove the end. The waits run in parallel, so a pass
 * costs one wait. A read that fails keeps its own row out of `gone`; `notes`, when given,
 * gets the latest read of each row, so the caller can store it. A pass that runs out of its
 * budget, or throws, fails as a whole: it names no row, and the next pass starts over.
 */
export async function findGone(
  rows: readonly SessionRow[],
  deps: GoneDeps,
  budgetMs: number = GONE_PASS_BUDGET_MS,
  notes?: Map<string, ReadNote>,
): Promise<GonePass> {
  const { clock } = deps;
  const deadline = clockDeadline(clock, budgetMs);
  const late = (rows: readonly SessionRow[]): GonePass => ({
    ok: false,
    why: `ran out of time on ${rows.map((r) => r.name).join(", ") || "the second read"}`,
  });

  const read = async (row: SessionRow): Promise<Read | "late"> => {
    // A stopped VM cannot answer, and nothing runs on it: no call is made and the unit counts as ended.
    if (deps.powerOf?.(row.machine) === "stopped") {
      notes?.set(row.session_id, { row, error: null, stoppedPower: true });
      return "ended";
    }
    const res = await settleWithin(clock, deadline.remainingMs(), (signal) =>
      deps.runner.status(statusRefOf(row), { timeoutMs: deadline.remainingMs(), signal }),
    );
    if (!res.done) return "late";
    if (!res.value.ok) {
      const error = describeSessionError(res.value.error);
      warn(deps.logger, `${row.name}: ${error}; counted as unreachable`);
      notes?.set(row.session_id, { row, error });
      return "unknown";
    }
    notes?.set(row.session_id, { row, error: null, noPane: res.value.value === "no-pane" });
    return res.value.value === "running" ? "alive" : "ended";
  };

  try {
    const first = await Promise.all(
      rows
        .filter((row) => !isPendingRemoteStart(row) && !isStartingLocally(row, clock.now()))
        .map(async (row) => ({ row, seen: await read(row), at: clock.now() })),
    );
    const slow = first.filter((f) => f.seen === "late").map((f) => f.row);
    if (slow.length > 0) return late(slow);
    const candidates = first.filter((f) => f.seen === "ended");
    if (candidates.length === 0) return { ok: true, gone: [] };
    // The second read needs the rest of the wait and time to answer.
    if (deadline.remainingMs() <= GONE_CONFIRM_MS) return late(candidates.map((c) => c.row));

    const second = await Promise.all(
      candidates.map(async (c): Promise<{ row: SessionRow; seen: Read | "late" }> => {
        for (let i = 0; clock.now() - c.at < GONE_CONFIRM_MS; i++) {
          if (i >= MAX_WAITS) return { row: c.row, seen: "unknown" };
          if (deadline.remainingMs() <= GONE_CONFIRM_MS) return { row: c.row, seen: "late" };
          await clock.sleep(c.at + GONE_CONFIRM_MS - clock.now());
        }
        // The second read exists to see a change over time: it is never the pass's snapshot.
        return { row: c.row, seen: await freshRead(() => read(c.row)) };
      }),
    );
    const slower = second.filter((s) => s.seen === "late").map((s) => s.row);
    if (slower.length > 0) return late(slower);
    if (deadline.expired()) return late(candidates.map((c) => c.row));
    return { ok: true, gone: second.filter((s) => s.seen === "ended").map((s) => s.row) };
  } catch (e) {
    return { ok: false, why: e instanceof Error ? e.message : String(e) };
  }
}

// Production callers hold sessionsLock across this operation. This queue also serializes
// callers sharing one Store, including tests and in-process deliveries.
const passes = new WeakMap<Store, Promise<void>>();

/**
 * The shared gone check: finds the ended rows and records them together, in one store
 * transaction, only when the pass finished. `by` names the caller in each exit event.
 * Then it stops the unit of each recent session that ended as done and still runs.
 * Returns the ids it recorded; a pass that failed, or a write that failed, records none.
 * Callers must hold sessionsLock, which also protects against cross-process resume and stop.
 */
export async function markGone(
  rows: readonly SessionRow[],
  deps: GoneDeps & { readonly store: Store },
  by: string,
  budgetMs: number = GONE_PASS_BUDGET_MS,
): Promise<{ readonly recorded: string[]; readonly failed: boolean }> {
  const previous = passes.get(deps.store) ?? Promise.resolve();
  let release!: () => void;
  const queued = new Promise<void>((resolve) => {
    release = resolve;
  });
  passes.set(deps.store, queued);
  await previous;
  let marked: { readonly recorded: string[]; readonly failed: boolean };
  try {
    marked = await markGoneRows(rows, deps, by, budgetMs);
  } finally {
    if (passes.get(deps.store) === queued) passes.delete(deps.store);
    release();
  }
  // Then every recent gone session that ended as done must have no unit left running.
  if (!deps.abandoned?.() && !deps.skipDoneCleanup)
    await cleanDoneUnits({ ...deps, hq: HQ_MACHINE });
  return marked;
}

/** Stores each read of the pass: a failed read makes the row unreachable, a good one clears it. */
function recordReads(
  notes: ReadonlyMap<string, ReadNote>,
  deps: GoneDeps & { store: Store },
): void {
  for (const { row, error } of notes.values()) {
    if (!currentAttempt(row, deps.store)) continue;
    try {
      if (error === null) {
        deps.store.markSessionReachable(row.session_id);
        continue;
      }
      if (deps.skipReadNotes) continue;
      deps.store.markSessionUnreachable(row.session_id, {
        error,
        power_state: deps.store.getMachinePower(row.machine)?.state ?? "unknown",
        last_activity_at: row.idle_since ?? row.resumed_at ?? row.started_at,
        liveness: null,
      });
    } catch (e) {
      warn(
        deps.logger,
        `${row.name}: could not store the read: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
}

async function markGoneRows(
  rows: readonly SessionRow[],
  deps: GoneDeps & { readonly store: Store },
  by: string,
  budgetMs: number = GONE_PASS_BUDGET_MS,
): Promise<{ readonly recorded: string[]; readonly failed: boolean }> {
  if (deps.abandoned?.()) return { recorded: [], failed: true };
  const notes = new Map<string, ReadNote>();
  const pass = await findGone(rows, deps, budgetMs, notes);
  if (!pass.ok) {
    warn(deps.logger, `gone check ${by}: ${pass.why}; no session marked gone`);
    return { recorded: [], failed: true };
  }
  if (deps.abandoned?.()) return { recorded: [], failed: true };
  recordReads(notes, deps);
  if (pass.gone.length === 0) return { recorded: [], failed: false };
  // The pane is read before any unit is stopped: after that it is gone.
  for (const row of pass.gone) {
    if (deps.abandoned?.() || !currentAttempt(row, deps.store)) continue;
    const runner = row.machine === HQ_MACHINE ? deps.runner : deps.runnerFor?.(row.machine);
    await captureEndedPane(row, runner, deps, {
      skipRead: notes.get(row.session_id)?.stoppedPower === true,
    });
  }
  const ended = (await stopMissingPanes(pass.gone, notes, deps)).filter((row) =>
    currentAttempt(row, deps.store),
  );
  if (deps.abandoned?.()) return { recorded: [], failed: true };
  const clean = await cleanEnds(
    ended.filter((row) => !notes.get(row.session_id)?.noPane),
    notes,
    deps,
  );
  try {
    const recorded = deps.store.atomically(() => {
      // Power proof may expire after the second read. Check it under the write lock.
      const valid = ended.filter(
        (row) =>
          !deps.abandoned?.() &&
          currentAttempt(row, deps.store) &&
          (!notes.get(row.session_id)?.stoppedPower || deps.powerOf?.(row.machine) === "stopped"),
      );
      return [
        ...deps.store.recordConfirmedGone(
          valid.filter((row) => !notes.get(row.session_id)?.noPane),
          by,
          clean,
        ),
        ...deps.store.recordConfirmedGone(
          valid.filter((row) => notes.get(row.session_id)?.noPane),
          "crash",
        ),
      ];
    });
    return { recorded, failed: false };
  } catch (e) {
    warn(
      deps.logger,
      `gone check ${by}: could not record the exits: ${e instanceof Error ? e.message : String(e)}`,
    );
    return { recorded: [], failed: true };
  }
}

function currentAttempt(row: SessionRow, store: Store): boolean {
  const now = store.getSession(row.session_id);
  return (
    now !== null &&
    (now.status === "running" || now.status === "unreachable") &&
    now.machine === row.machine &&
    now.handle === row.handle &&
    now.started_at === row.started_at &&
    now.resumed_at === row.resumed_at
  );
}

/** Stops the unit of one row; false when the stop failed and the row must stay live. */
async function stopRow(
  row: SessionRow,
  note: ReadNote | undefined,
  deps: GoneDeps,
): Promise<boolean> {
  // A machine recorded as stopped runs nothing, and cannot answer a stop.
  if (note?.stoppedPower === true) return true;
  const runner = row.machine === HQ_MACHINE ? deps.runner : deps.runnerFor?.(row.machine);
  if (!runner) return false;
  const stopped = await runner.stop(statusRefOf(row));
  if (stopped.ok) return true;
  warn(deps.logger, `${row.name}: ${describeSessionError(stopped.error)}; not marked gone`);
  return false;
}

/** Stops the unit of each row about to be marked gone; a row whose stop fails stays live. */
async function stopMissingPanes(
  rows: readonly SessionRow[],
  notes: ReadonlyMap<string, ReadNote>,
  deps: GoneDeps & { readonly store: Store },
): Promise<SessionRow[]> {
  const ended: SessionRow[] = [];
  for (const row of rows) {
    if (deps.abandoned?.() || !currentAttempt(row, deps.store)) continue;
    if (await stopRow(row, notes.get(row.session_id), deps)) ended.push(row);
  }
  return ended;
}
