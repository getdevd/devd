import type { SessionRow, Store } from "../core/store.ts";
import { exit, type LifecycleDeps, runnerOf } from "./lifecycle.ts";
import { refOf, statusRefOf } from "./ref.ts";
import { describeSessionError } from "./runner.ts";

/** Failed stop steps in one attempt after which devd stops retrying and asks the TL. */
const MAX_STOP_FAILURES = 3;

/** What one call of `idleStopStep` did. */
export type IdleStopResult = "exited" | "retry" | "cleared" | "gave-up" | "nothing";

type Failures = { readonly count: number; readonly stopCalled: boolean };

/** The attempt's `session.stop_failed` events: how many, and whether any is of stage `stop`. */
function failuresOf(store: Store, sessionId: string): Failures {
  const attempt = store.sessionAttempt(sessionId);
  const events = store
    .sessionEvents(sessionId)
    .filter((e) => e.kind === "session.stop_failed" && e.id > attempt);
  return { count: events.length, stopCalled: events.some((e) => e.data.stage === "stop") };
}

function tell(store: Store, row: SessionRow, key: string, text: string): void {
  if (row.project === null || row.card_id === null) return;
  store.sendOnce(
    "session.idle-stop-ask",
    { key: `${key}:${row.session_id}`, card: row.card_id },
    { kind: "idle-stop-ask", type: "ask", to: `tl:${row.project}`, text },
  );
}

/** Records the exit `idle` and sends the TL one ask. */
async function exitIdle(row: SessionRow, deps: LifecycleDeps): Promise<IdleStopResult> {
  await exit(row, "idle", deps);
  tell(
    deps.store,
    row,
    "stopped",
    `${row.name} is idle after 2 nudges and was stopped. Resume it with a message if it has more to do.`,
  );
  return "exited";
}

/** Stores a failed step; the third in the attempt ends the retries with one ask. */
function noteFailure(
  row: SessionRow,
  { store }: LifecycleDeps,
  before: Failures,
  stage: "status" | "stop",
  error: string,
): IdleStopResult {
  const sessionId = row.session_id;
  const markerKept = before.stopCalled || stage === "stop";
  store.appendEvent("session.stop_failed", {
    session: sessionId,
    attempt: store.sessionAttempt(sessionId),
    stage,
    error,
  });
  if (markerKept) {
    // Termination may have begun: the session stays marked, also when a status error had cleared it.
    store.markStopping(sessionId, () => true);
  } else {
    store.clearStopping(sessionId);
  }
  if (before.count + 1 < MAX_STOP_FAILURES) return markerKept ? "retry" : "cleared";
  const card = row.card_id ?? "";
  store.appendEvent("tick.act", {
    key: `stopfail:${sessionId}`,
    card,
    session: sessionId,
    action: "fail",
  });
  tell(
    store,
    row,
    "stopfail",
    markerKept
      ? `${row.name} is idle after 2 nudges and a stop failed: ${error}. Prompts to it are refused until you run devd stop or resume it.`
      : `${row.name} is idle after 2 nudges and could not be stopped: ${error}. It still takes prompts; resume it with a message or run devd stop.`,
  );
  return "gave-up";
}

/**
 * One step of the idle stop of a marked live session, for the tick rule. It reads the
 * runner status; a `stopped` session gets the exit `idle`, a running one is stopped.
 * A failed status read before any stop clears the stopping mark; once runner stop has
 * been called the mark stays until `stopped` is confirmed. The third failure in the
 * attempt records the act `stopfail:<session>`, asks the TL once and ends the retries.
 */
export async function idleStopStep(
  sessionId: string,
  deps: LifecycleDeps,
): Promise<IdleStopResult> {
  const { store } = deps;
  const row = store.getSession(sessionId);
  if (row === null || row.status === "gone") return "nothing";
  const before = failuresOf(store, sessionId);
  if (before.count >= MAX_STOP_FAILURES) return "nothing";
  const runner = runnerOf(row, deps);
  const status = await runner.status(statusRefOf(row));
  let error: string;
  let stage: "status" | "stop";
  if (status.ok && status.value === "stopped") return await exitIdle(row, deps);
  if (status.ok) {
    const stopped = await runner.stop(refOf(row));
    if (stopped.ok) {
      if (status.value === "no-pane") {
        await exit(row, null, deps, "crash");
        return "exited";
      }
      return await exitIdle(row, deps);
    }
    error = describeSessionError(stopped.error);
    stage = "stop";
  } else {
    error = describeSessionError(status.error);
    stage = "status";
    // The stop may have begun and the status is unreadable: ask for the stop again.
    if (before.stopCalled && (await runner.stop(refOf(row))).ok) return await exitIdle(row, deps);
  }
  return noteFailure(row, deps, before, stage, error);
}
