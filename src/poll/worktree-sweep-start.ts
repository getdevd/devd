import { randomUUID } from "node:crypto";
import type { Clock } from "../core/clock.ts";
import type { EventRow, Store } from "../core/store.ts";
import { type Alive, type Proc, selfProc } from "./retro-solve-claim.ts";

/** The clean-up of landed worktrees starts again this long after the last one ended. */
export const WORKTREE_SWEEP_EVERY_MS = 60 * 60 * 1000;

/** The command stores this event when it starts to run, and the next one when it ends. */
export const SWEEP_STARTED = "worktree.sweep-started";
export const SWEEP_ENDED = "worktree.sweep-ended";

/** Starts `devd worktree sweep --once --run <token>` outside this process; the id of the child. */
export type StartSweep = (token: string) => { readonly pid: number | null };

type Run = { readonly token: string; readonly at: number; readonly proc: Proc };

/** The newest run that has started; its process is the one named by its start event. */
function lastRun(store: Store): { run: Run | null; ended: readonly EventRow[] } {
  const events = store.eventsOfKind(SWEEP_STARTED, SWEEP_ENDED);
  const start = events.filter((e) => e.kind === SWEEP_STARTED).at(-1);
  const ended = events.filter((e) => e.kind === SWEEP_ENDED);
  if (start === undefined || typeof start.data.token !== "string") return { run: null, ended };
  const { pid, started } = start.data;
  const proc = {
    pid: typeof pid === "number" ? pid : -1,
    started: typeof started === "string" ? started : null,
  };
  return { run: { token: start.data.token, at: start.at, proc }, ended };
}

/** The token of the newest run that has a start event, going or not. */
export function newestSweepToken(store: Store): string | null {
  return lastRun(store).run?.token ?? null;
}

/** The token of the run that is still going: it has no end event and its process lives. */
export function runningSweep(store: Store, alive: Alive): string | null {
  const { run, ended } = lastRun(store);
  if (run === null || ended.some((e) => e.data.token === run.token)) return null;
  return alive(run.proc) ? run.token : null;
}

/**
 * Starts the clean-up of landed worktrees as its own process, when none runs and the last one
 * ended an hour ago or more (or none ran yet), and the store holds a worktree. It does not wait
 * for the child. A run is told apart by its token, and its process by its start time as well as
 * its id, so a reused id is not taken for it. A child that died with no end event counts as
 * ended when it started, so a child that fails at once is not started again at each pass.
 * Returns true when it started one.
 */
export function startWorktreeSweep(deps: {
  readonly store: Store;
  readonly clock: Clock;
  readonly alive: Alive;
  readonly start: StartSweep;
  readonly warn: (line: string) => void;
}): boolean {
  // With no stored worktree there is nothing to clean up, so no process starts.
  if (deps.store.listWorktrees().length === 0) return false;
  const now = deps.clock.now();
  const token = randomUUID();
  // The check and the claim are one write transaction, as the command's own claim is, so a
  // sweep by hand cannot take the place between them. The claim names this process until the
  // child records its own.
  const reserved = deps.store.atomicallyNow(() => {
    if (runningSweep(deps.store, deps.alive) !== null) return false;
    const { run, ended } = lastRun(deps.store);
    const failed = (e: EventRow) => e.data.failed === true;
    const gaveUp = run !== null && ended.some((e) => failed(e) && e.data.token === run.token);
    const last = Math.max(
      0,
      gaveUp ? 0 : (run?.at ?? 0),
      ...ended.filter((e) => !failed(e)).map((e) => e.at),
    );
    if (last > 0 && now - last < WORKTREE_SWEEP_EVERY_MS) return false;
    const me = selfProc();
    deps.store.appendEvent(SWEEP_STARTED, { token, pid: me.pid, started: me.started });
    return true;
  });
  if (!reserved) return false;
  try {
    // The child records its own process; the poll writes nothing more for this run.
    deps.start(token);
    return true;
  } catch (e) {
    // The claim is given up, and the next pass tries again.
    deps.store.appendEvent(SWEEP_ENDED, { token, failed: true, removed: [], warnings: [] });
    deps.warn(`worktree sweep not started: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}
