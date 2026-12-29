import { CardId } from "../core/ids.ts";
import type { SessionRow } from "../core/store.ts";
import { isStopCondition, waitStopData } from "../core/wait-declaration.ts";
import { parseStopCondition, stopConditionField, stopConditionText } from "../core/wait-until.ts";
import { deliveryText } from "../messages/render.ts";
import { describeResult, newestRequest, resultOf } from "../pmv/rehearsal.ts";
import { stopSessionLocked } from "../sessions/lifecycle.ts";
import { ownedBy } from "../sessions/target.ts";
import { openWaitStops, verifierWaits, type WaitStop } from "./open-wait.ts";
import { recordAct, recordError, type TickCtx } from "./pass.ts";
import { answeredNeedBlocker, readLocal } from "./wait-condition.ts";
import { type LiveReads, liveOnHost, toolActivity } from "./waiting-wake.ts";

export { openWaitStops, verifierWaits };

/** What the stop and the hold read. */
type WaitCtx = Pick<TickCtx, "store" | "life" | "tally" | "failed"> & LiveReads;

const live = (r: SessionRow): boolean => r.status === "running" || r.status === "waiting-in-hook";

/** True when `tick.stop-cleared` was written for the stop: its condition was seen to hold. */
export const stopCleared = (ctx: Pick<WaitCtx, "store">, stop: number): boolean =>
  ctx.store.eventExists("tick.stop-cleared", { stop });

/**
 * The stop that holds the session, or undefined: an open stop the session exited for, whose
 * condition `resumeCleared` has not yet seen to hold. No rule may resume a held session.
 */
export function heldByStop(ctx: WaitCtx, session: string): WaitStop | undefined {
  const stop = openWaitStops(ctx).get(session);
  return stop?.exited === true && !stopCleared(ctx, stop.id) ? stop : undefined;
}

/** When the stated wait of the row ends, or null when it stated no duration. */
function waitEnd(row: SessionRow): number | null {
  if (row.wait_started_at == null || row.wait_minutes == null) return null;
  return row.wait_started_at + row.wait_minutes * 60_000;
}

/** Appends the stop as an intent before the session stops, once for each wait of the session. */
function recordIntent(ctx: WaitCtx, project: string, row: SessionRow): void {
  const started = row.wait_started_at ?? null;
  if (
    started !== null &&
    ctx.store.eventExists("tick.wait-stop", { session: row.session_id, started })
  )
    return;
  ctx.store.appendEvent("tick.wait-stop", waitStopData(row, project, "waiting"));
}

/** Stops the session for its wait; false when the stop failed. */
async function stopForWait(ctx: WaitCtx, project: string, row: SessionRow): Promise<boolean> {
  const card = row.card_id ?? "";
  const reason = `waiting: ${row.wait_reason}`;
  const stopped = await stopSessionLocked(
    row.session_id,
    ctx.life,
    undefined,
    undefined,
    undefined,
    {
      name: "waiting",
      why: reason,
    },
  );
  if (!stopped.ok) {
    recordError(ctx, project, card, "stop", `stop failed: ${stopped.error.kind}`);
    return false;
  }
  ctx.store.recordStopOfGone(row.session_id, "devd", reason);
  recordAct(ctx, project, {
    key: `wait-stop:${row.session_id}:${row.wait_started_at}`,
    card,
    session: row.session_id,
    action: "stop",
  });
  return true;
}

/** Ends the stated wait of each live Engineer whose duration has passed: its one wake message is queued. */
export function endElapsedWaits(ctx: Pick<WaitCtx, "store" | "life">, project: string): void {
  const now = ctx.life.clock.now();
  for (const row of ctx.store.runningSessions()) {
    if (row.role !== "engineer" || row.project !== project || row.wait_reason == null) continue;
    const until = waitEnd(row);
    if (until !== null && now >= until) ctx.store.endWait(row.session_id);
  }
}

/** True when the open stop of the session is an intent of this wait that no stop has completed. */
function pendingIntent(ctx: WaitCtx, row: SessionRow): boolean {
  const stop = openWaitStops(ctx).get(row.session_id);
  return (
    stop !== undefined &&
    !stop.exited &&
    !stop.hand &&
    stop.rule === "waiting" &&
    row.wait_reason != null &&
    row.wait_started_at === stop.started
  );
}

/**
 * Ends the wait where it is when its command condition already holds: the session runs, so it
 * is not stopped. Returns true when the wait ended.
 */
function endMetWait(ctx: WaitCtx, project: string, row: SessionRow): boolean {
  const condition = parseStopCondition(row.wait_until ?? "");
  if (condition === null || row.card_id === null) return false;
  if (!stopConditionText(condition).startsWith("command:")) return false;
  const started = row.wait_started_at ?? null;
  const until = waitEnd(row);
  const reading = readLocal(ctx.store, ctx.life.clock.now(), {
    id: 0,
    at: started ?? ctx.life.clock.now(),
    session: row.session_id,
    card: row.card_id,
    project,
    until,
    reason: row.wait_reason ?? "",
    rule: "waiting",
    condition,
    started,
    hand: false,
    exited: false,
  });
  if (reading?.state !== "satisfied") return false;
  if (!ctx.store.endWait(row.session_id, true)) return false;
  ctx.store.appendEvent("tick.wait-met", {
    session: row.session_id,
    card: row.card_id,
    condition: stopConditionField(condition),
    started,
    until,
  });
  return true;
}

/** True when the wait is on a command other than verify that is in flight for the card. */
function ownCommandRuns(ctx: WaitCtx, row: SessionRow): boolean {
  const condition = parseStopCondition(row.wait_until ?? "");
  if (condition === null || row.card_id === null) return false;
  const text = stopConditionText(condition);
  if (!text.startsWith("command:") || text === "command:verify") return false;
  return ctx.store.commandInFlight(CardId.parse(row.card_id), text.slice("command:".length));
}

/**
 * True when the wait is on a time or on minutes alone and the session's own background job keeps
 * it: a running job (or an unreadable activity) stops nothing, and the first sight of the job is
 * stored as `tick.wait-kept`. When that job has ended, the wait is cleared and the session stays:
 * the end of the job wakes it, and a stop would cut its work.
 */
async function ownJobHoldsWait(ctx: WaitCtx, row: SessionRow): Promise<boolean> {
  const cond = parseStopCondition(row.wait_until ?? "");
  if (cond !== null && !stopConditionText(cond).startsWith("time:")) return false;
  const key = { session: row.session_id, started: row.wait_started_at ?? 0 };
  const running = await toolActivity(ctx, row);
  if (running === null) return true;
  if (running) {
    if (!ctx.store.eventExists("tick.wait-kept", key)) ctx.store.appendEvent("tick.wait-kept", key);
    return true;
  }
  if (!ctx.store.eventExists("tick.wait-kept", key)) return false;
  ctx.store.clearWait(row.session_id, false);
  return true;
}

/** Stops the session for the wait it stated: the intent first, then the stop. */
async function stopNewWait(ctx: WaitCtx, project: string, row: SessionRow): Promise<void> {
  if (row.wait_reason == null || row.card_id === null) return;
  const until = waitEnd(row);
  // A wait whose time has passed ends where it is: the session is awake, so it is not stopped.
  if (until !== null && ctx.life.clock.now() >= until) return;
  // A wait with neither a condition nor a duration is not a stop condition: it stays a note.
  if (!isStopCondition(row)) return;
  if (openWaitStops(ctx).get(row.session_id)?.started === row.wait_started_at) return;
  if (endMetWait(ctx, project, row)) return;
  // A command of the session other than verify needs the session to store its end: no stop while it runs.
  if (ownCommandRuns(ctx, row)) return;
  // A verify of the card runs, or its host cannot be read: the stop would kill nothing it needs, but wait for its end.
  if ((await liveOnHost(ctx, row, row.card_id)) !== false) return;
  if (await ownJobHoldsWait(ctx, row)) return;
  recordIntent(ctx, project, row);
  await stopForWait(ctx, project, row);
}

/**
 * Stops each live Engineer that stated a wait, once, so its slot is free while the card waits.
 * The stop and its typed condition are one event, written before the stop of the session: a crash
 * between the two leaves an intent for a live session, which the next pass completes.
 */
export async function stopWaiting(ctx: WaitCtx, project: string): Promise<void> {
  const rows = ctx.store
    .runningSessions()
    .filter((r) => r.role === "engineer" && r.project === project && live(r) && r.card_id !== null);
  // An intent that no stop completed is finished first, whatever the deadline now says.
  for (const row of rows) if (pendingIntent(ctx, row)) await stopForWait(ctx, project, row);
  // A wait that ended before its intent was seen needs no stop: it ends where it is.
  endElapsedWaits(ctx, project);
  for (const row of rows) await stopNewWait(ctx, project, row);
}

/** The wake text of a rehearsal: the result of each live check, and what to do next. */
function rehearsalWake(ctx: Pick<WaitCtx, "store">, stop: WaitStop): string {
  const request = newestRequest(ctx.store, stop.card);
  const result = request === null ? null : resultOf(ctx.store, stop.card, request.id);
  const head = "wait ended: the rehearsal of the live checks has ended.";
  if (result === null) return `${head} It has no stored result; run devd review again.`;
  const ok = result.ended === "report" && result.entries.every((e) => e.verdict === "CAN_RUN");
  return `${head}\n${describeResult(result)}\n${
    ok
      ? "Every live check can run. Run devd review again."
      : "A check has a setup problem or was not judged. Correct the script or the run conditions, commit, and run devd review again; when a check cannot work, run devd card propose with the reason."
  }`;
}

/** The answer that ended a wait on a need, as a line for the wake text; empty when none. */
function answerLine(ctx: Pick<WaitCtx, "store">, stop: WaitStop, source: string): string {
  if (source !== "need" || stop.condition === null) return "";
  const answer = answeredNeedBlocker(ctx.store, stop.condition.ref, stop.card)?.answer;
  return answer == null || answer === "" ? "" : `\nanswer: ${answer}`;
}

/**
 * The wake text of a resume: what cleared the stop, then each unacked message of the session. The
 * resume is exact, so it lists them itself: the held session read none. No time comparison
 * decides it; a message is unread until acked, whatever second it or the stop was written in.
 */
export function wakeText(
  ctx: Pick<WaitCtx, "store">,
  session: SessionRow,
  stop: WaitStop,
  source: string,
): string {
  const named = stop.condition === null ? "" : ` (${stopConditionText(stop.condition)})`;
  const wake =
    source === "deadline"
      ? `wait ended: ${stop.reason}; check it and continue, or run devd waiting again`
      : source === "rehearsal"
        ? rehearsalWake(ctx, stop)
        : `wait ended: ${source} holds${named}; continue${answerLine(ctx, stop, source)}`;
  const unread = ctx.store.pendingMessages(ownedBy(session));
  return unread.length === 0
    ? wake
    : `${wake}\n\n${deliveryText(unread, undefined, undefined, "after-action")}`;
}
