import { exemptCard } from "../core/ids.ts";
import type { EventRow, SessionRow } from "../core/store.ts";
import { stopSessionLocked } from "../sessions/lifecycle.ts";
import { leftForLimitOf } from "../sessions/limit-quiet.ts";
import { heldBy } from "../sessions/target.ts";
import { idleNudgeText, toolFree } from "./finish.ts";
import { isParked, recordPark } from "./park.ts";
import { budgetEnded, recordAct, recordError, type TickCtx } from "./pass.ts";
import {
  idleMinutes,
  idleRepeatLimit,
  lastProgress,
  noteActivity,
  nudgeMinutes,
} from "./watchdog.ts";

/** The stop reason of an Engineer whose card landed and closed out. */
const LANDED_REASON = "card landed";

/** The stop reason of an Engineer that idled for `minutes`. */
const idleReason = (minutes: number): string => `idle ${minutes} minutes`;

/**
 * True when a state holds the session: a verifier, an open `devd waiting` window, an open
 * ask, a pending message of any age, a stop in progress, an exempt card or a running tool.
 */
async function held(ctx: TickCtx, row: SessionRow, own: number | null = null): Promise<boolean> {
  if (row.verifier === true || row.wait_reason != null || row.stopping_since !== null) return true;
  if (exemptCard(ctx.config.watchdog?.exempt_cards, row.card_id)) return true;
  const addrs = heldBy(row);
  if (ctx.store.unansweredAsksFrom(addrs).length > 0) return true;
  if (ctx.store.pendingMessages(addrs).some((m) => m.id !== own)) return true;
  return !(await toolFree(ctx, row));
}

/** True when the card landed in this session's run and its closeout comment was posted after. */
function landedAndClosedOut(ctx: TickCtx, row: SessionRow, card: string): boolean {
  const landed = ctx.store.eventWhere("card.landed", { card }, "newest");
  if (landed === null || landed.at < Math.max(row.started_at, row.resumed_at ?? 0)) return false;
  return ctx.store
    .cardEvents(card)
    .some((e) => e.kind === "card.closeout-posted" && e.id > landed.id);
}

/** Stops the session and writes the one `session.stop-reason` event; false when the stop failed. */
async function stopWithReason(
  ctx: TickCtx,
  project: string,
  row: SessionRow,
  card: string,
  reason: string,
  idle?: "idle",
): Promise<boolean> {
  // An idle stop keeps no actor: the card is unfinished and the ranked pickup may resume it.
  const stopped =
    idle === undefined
      ? await stopSessionLocked(row.session_id, ctx.life, "stop", "tick", "tick", {
          name: "early-stop",
          why: reason,
        })
      : await stopSessionLocked(row.session_id, ctx.life, "idle", "tick");
  if (!stopped.ok) {
    recordError(ctx, project, card, "stop", `stop failed: ${stopped.error.kind}`);
    return false;
  }
  ctx.store.appendEvent("session.stop-reason", {
    session: row.session_id,
    actor: "tick",
    reason,
  });
  recordAct(ctx, project, {
    key: `stop:${row.session_id}`,
    card,
    session: row.session_id,
    action: "stop",
  });
  return true;
}

function engineers(ctx: TickCtx, project: string): SessionRow[] {
  return ctx.store
    .runningSessions()
    .filter(
      (r) =>
        r.role === "engineer" &&
        r.project === project &&
        r.card_id !== null &&
        !leftForLimitOf(ctx, r),
    );
}

/**
 * Rule: stops each Engineer whose card has `card.landed` and a posted closeout, without
 * waiting for the Done state or a pane idle. A held session stays.
 */
export async function stopLanded(ctx: TickCtx, project: string): Promise<void> {
  for (const row of engineers(ctx, project)) {
    if (budgetEnded(ctx)) break;
    const card = row.card_id ?? "";
    try {
      if (!landedAndClosedOut(ctx, row, card) || (await held(ctx, row))) continue;
      await stopWithReason(ctx, project, row, card, LANDED_REASON);
    } catch (e) {
      recordError(ctx, project, card, "stop", e);
    }
  }
}

/** True when the Engineer made no progress for `minutes` and no state holds it. */
async function idleDue(
  ctx: TickCtx,
  row: SessionRow,
  minutes: number,
  own: number | null,
): Promise<boolean> {
  if (row.verifier === true || row.wait_reason != null) return false;
  await noteActivity(ctx, row);
  if (ctx.life.clock.now() - lastProgress(ctx, row) < minutes * 60_000) return false;
  return !(await held(ctx, row, own));
}

/** The `cause` of the park of a card whose Engineers idled out `watchdog.idle_repeat_limit` times in a row. */
const IDLE_LOOP_CAUSE = "idle-loop";

/** True for the stop reason of an idle stop of this rule. */
const isIdleReason = (reason: unknown): boolean =>
  typeof reason === "string" && /^idle \d+ minutes$/.test(reason);

/**
 * The idle stops of one card in a row, newest streak: each idle stop adds one; a `card.done`,
 * `card.blocked` or `card.landed` event of the card, or a stop of its Engineer for another
 * reason, ends the streak. Returns the count and the id of the first stop of the streak.
 */
function idleStreak(ctx: TickCtx, card: string): { count: number; first: number } {
  let count = 0;
  let first = 0;
  const events = ctx.store.eventsOfKind(
    "session.stop-reason",
    "card.done",
    "card.blocked",
    "card.landed",
  );
  for (const e of events) {
    const idle = idleStopOfCard(ctx, e, card);
    if (idle === "other") continue;
    if (idle === "stop") {
      if (count === 0) first = e.id;
      count += 1;
    } else count = 0;
  }
  return { count, first };
}

/**
 * What an event means for the idle streak of a card: `stop` for an idle stop of its Engineer,
 * `reset` for an outcome or another stop of it, `other` for an event of another card.
 */
function idleStopOfCard(ctx: TickCtx, e: EventRow, card: string): "stop" | "reset" | "other" {
  if (e.kind !== "session.stop-reason") return e.data.card === card ? "reset" : "other";
  const session = typeof e.data.session === "string" ? e.data.session : null;
  if (session === null || ctx.store.getSession(session)?.card_id !== card) return "other";
  return isIdleReason(e.data.reason) ? "stop" : "reset";
}

/**
 * Parks the card with cause `idle-loop` and asks the EM once for the streak, when the idle
 * stops of the card in a row reached `watchdog.idle_repeat_limit`.
 */
function parkIdleLoop(ctx: TickCtx, project: string, card: string): void {
  const { count, first } = idleStreak(ctx, card);
  if (count < idleRepeatLimit(ctx.config)) return;
  if (!isParked(ctx.store, card, project, ctx.config))
    recordPark(ctx.store, {
      card,
      project,
      reason: `idle ${count} times in a row`,
      by: "tick",
      until: null,
      cause: IDLE_LOOP_CAUSE,
    });
  ctx.store.sendOnce(
    "tick.idle-loop-ask",
    { key: `${card}:${first}`, card },
    {
      kind: "session-stuck-em",
      type: "ask",
      to: "em",
      card_id: card,
      text: `${card}: its Engineer idled out ${count} times in a row, so devd parked the card and will not resume it. Look at why it idles, then lift the park with devd card unpark ${card}, or rewrite the card.`,
    },
  );
}

/** The newest idle nudge of the session in its current attempt, or null. */
function nudgeOf(ctx: TickCtx, row: SessionRow): EventRow | null {
  const attempt = ctx.store.sessionAttempt(row.session_id);
  const e = ctx.store.eventWhere("tick.idle-nudged", { session: row.session_id }, "newest");
  if (e === null || e.id <= attempt) return null;
  const cancelled = ctx.store.eventWhere(
    "tick.idle-nudge-cancelled",
    { session: row.session_id },
    "newest",
  );
  return cancelled !== null && cancelled.id > e.id ? null : e;
}

/** Queues the one idle nudge of the attempt and records it. */
function nudge(ctx: TickCtx, row: SessionRow): void {
  const card = row.card_id ?? "";
  const message = ctx.store.addDevdMessage({
    kind: "session-nudge",
    type: "message",
    from: "tick",
    to: row.name,
    text: idleNudgeText(card),
  });
  ctx.store.appendEvent("tick.idle-nudged", { session: row.session_id, card, message });
}

/**
 * Handles one Engineer with no progress for `minutes`: the first time in an attempt it gets
 * one nudge; it is stopped, with its card left In Progress, when it still makes no progress
 * `watchdog.nudge_minutes` after that. The stop records no actor, so the ranked pickup may
 * resume the card.
 */
async function idleStep(ctx: TickCtx, project: string, row: SessionRow, minutes: number) {
  const card = row.card_id ?? "";
  const open = nudgeOf(ctx, row);
  const ownMessage = typeof open?.data.message === "number" ? open.data.message : null;
  // Another pending message ends the window for good: acking it later cannot bring the nudge back.
  if (open !== null && ctx.store.pendingMessages(heldBy(row)).some((m) => m.id !== ownMessage)) {
    ctx.store.appendEvent("tick.idle-nudge-cancelled", { session: row.session_id, card });
    return;
  }
  if (!(await idleDue(ctx, row, minutes, ownMessage))) return;
  // Progress after a nudge ends its window: a stale nudge never justifies a stop, so a
  // new quiet spell of `minutes` gets its own nudge.
  const nudged = open !== null && lastProgress(ctx, row) <= open.at ? open : null;
  if (nudged === null) {
    nudge(ctx, row);
    return;
  }
  if (ctx.life.clock.now() - nudged.at < nudgeMinutes(ctx.config) * 60_000) return;
  if (await stopWithReason(ctx, project, row, card, idleReason(minutes), "idle")) {
    // The stopped session reads the resume message, not the old nudge: it must not hold the next idle stop.
    if (ownMessage !== null) ctx.store.ackMessages([ownMessage], heldBy(row));
    parkIdleLoop(ctx, project, card);
  }
}

/**
 * Rule: nudges each Engineer with no progress (no tool call, no output) for
 * `watchdog.idle_minutes` once, and stops it when it still makes none for
 * `watchdog.nudge_minutes`. The card stays In Progress, so the `started` rank resumes it; a card
 * that idles out `watchdog.idle_repeat_limit` times in a row is parked. 0 turns it off.
 */
export async function stopIdleNoWork(ctx: TickCtx, project: string): Promise<void> {
  const minutes = idleMinutes(ctx.config);
  if (minutes <= 0) return;
  for (const row of engineers(ctx, project)) {
    if (budgetEnded(ctx)) break;
    try {
      await idleStep(ctx, project, row, minutes);
    } catch (e) {
      recordError(ctx, project, row.card_id, "stop", e);
    }
  }
}
