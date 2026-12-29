/**
 * The stored state of a session, in two levels. `state` says whether the session is running,
 * stopped or ended; `substate` names the reason. `moveSession` in the store is the one writer;
 * the columns `status` and `exit_reason` are its output, so older readers keep working.
 */
import { z } from "zod";

export const SessionLevel = z.enum(["running", "stopped", "ended"]);
export type SessionLevel = z.infer<typeof SessionLevel>;

export const SessionSubstate = z.enum([
  "active",
  "waiting",
  "unreachable",
  "wait",
  "idle",
  "limit",
  "person",
  "unrecorded",
  "finished",
  "done",
  "card-closed",
]);
export type SessionSubstate = z.infer<typeof SessionSubstate>;

/** The substates of each state. */
const SUBSTATES: Readonly<Record<SessionLevel, readonly SessionSubstate[]>> = {
  running: ["active", "waiting", "unreachable"],
  stopped: ["wait", "idle", "limit", "person", "unrecorded", "finished"],
  ended: ["done", "card-closed"],
};

/** A place a session can be in: a state and a substate that belongs to it. */
export type Place = { readonly state: SessionLevel; readonly substate: SessionSubstate };

type StatusColumns = {
  readonly status: "running" | "waiting-in-hook" | "gone" | "unreachable";
  readonly exit_reason: "done" | "stop" | "wall-time" | "blocked" | "idle" | "ended" | null;
};

/** The old columns that a place writes. */
const COLUMNS: Readonly<Record<SessionSubstate, StatusColumns>> = {
  active: { status: "running", exit_reason: null },
  waiting: { status: "waiting-in-hook", exit_reason: null },
  unreachable: { status: "unreachable", exit_reason: null },
  wait: { status: "gone", exit_reason: "blocked" },
  idle: { status: "gone", exit_reason: "idle" },
  limit: { status: "gone", exit_reason: "wall-time" },
  person: { status: "gone", exit_reason: "stop" },
  unrecorded: { status: "gone", exit_reason: null },
  finished: { status: "gone", exit_reason: "ended" },
  done: { status: "gone", exit_reason: "done" },
  "card-closed": { status: "gone", exit_reason: "done" },
};

/** Throws when the substate does not belong to the state. */
export function checkPlace(state: SessionLevel, substate: SessionSubstate): void {
  if (!SUBSTATES[state].includes(substate))
    throw new Error(`substate ${substate} does not belong to state ${state}`);
}

export function columnsOf(substate: SessionSubstate): StatusColumns {
  return COLUMNS[substate];
}

/** The place that the old columns of a row name (the migration, and a row inserted with a status). */
export function placeOfColumns(
  status: StatusColumns["status"],
  exitReason: StatusColumns["exit_reason"],
): Place {
  if (status === "running") return { state: "running", substate: "active" };
  if (status === "waiting-in-hook") return { state: "running", substate: "waiting" };
  if (status === "unreachable") return { state: "running", substate: "unreachable" };
  switch (exitReason) {
    case "done":
      return { state: "ended", substate: "done" };
    case "blocked":
      return { state: "stopped", substate: "wait" };
    case "idle":
      return { state: "stopped", substate: "idle" };
    case "wall-time":
      return { state: "stopped", substate: "limit" };
    case "stop":
      return { state: "stopped", substate: "person" };
    case "ended":
      return { state: "stopped", substate: "finished" };
    case null:
      return { state: "stopped", substate: "unrecorded" };
  }
}

/** The SQL that gives every row its place from `status` and `exit_reason`, for the migration. */
export const FILL_PLACE_SQL = `UPDATE sessions SET
  state = CASE
    WHEN status <> 'gone' THEN 'running'
    WHEN exit_reason = 'done' THEN 'ended'
    ELSE 'stopped' END,
  substate = CASE
    WHEN status = 'running' THEN 'active'
    WHEN status = 'waiting-in-hook' THEN 'waiting'
    WHEN status = 'unreachable' THEN 'unreachable'
    WHEN exit_reason = 'done' THEN 'done'
    WHEN exit_reason = 'blocked' THEN 'wait'
    WHEN exit_reason = 'idle' THEN 'idle'
    WHEN exit_reason = 'wall-time' THEN 'limit'
    WHEN exit_reason = 'stop' THEN 'person'
    WHEN exit_reason = 'ended' THEN 'finished'
    ELSE 'unrecorded' END`;

const RUNNING = SUBSTATES.running;
const STOPPED = SUBSTATES.stopped;

/**
 * The allowed moves, by the substate a session leaves. A running session changes among its
 * substates, stops or ends. A stopped session resumes, or ends with its card. An ended session
 * can only run again (a resume that a person ordered).
 */
const MOVES: Readonly<Record<SessionSubstate, readonly SessionSubstate[]>> = {
  active: [...RUNNING.filter((s) => s !== "active"), ...STOPPED, "done", "card-closed"],
  waiting: [...RUNNING.filter((s) => s !== "waiting"), ...STOPPED, "done", "card-closed"],
  unreachable: [...RUNNING.filter((s) => s !== "unreachable"), ...STOPPED, "done", "card-closed"],
  wait: ["active", "done", "card-closed"],
  idle: ["active", "done", "card-closed"],
  limit: ["active", "done", "card-closed"],
  person: ["active", "done", "card-closed"],
  unrecorded: ["active", "done", "card-closed"],
  finished: ["active", "done", "card-closed"],
  done: ["active"],
  "card-closed": ["active"],
};

export function moveAllowed(from: Place, to: Place): boolean {
  return MOVES[from.substate].includes(to.substate);
}
