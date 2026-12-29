import { createHash } from "node:crypto";
import { HQ_MACHINE, tickWaitingWakeMin } from "../core/config.ts";
import { CardId } from "../core/ids.ts";
import type { EventRow, SessionRow } from "../core/store.ts";
import { runnerOf } from "../sessions/lifecycle.ts";
import { leftForLimitOf } from "../sessions/limit-quiet.ts";
import { refOf } from "../sessions/ref.ts";
import { heldBy } from "../sessions/target.ts";
import { markerLive } from "../verify/marker.ts";
import { isParked } from "./park.ts";
import { type TickCtx, timed } from "./pass.ts";
import { paneReport } from "./waiting-pane.ts";

const MINUTE_MS = 60_000;
const PANE_LINES = 60;

/** The key of one wait episode: the card and the done report text. */
const episodeKey = (card: string, report: string): string =>
  `${card}\n${createHash("sha256").update(report).digest("hex")}`;

/**
 * The open episode of each card, from one read of the marks and clears: the card's newest
 * `tick.waiting-mark`, kept only when no clear names it.
 */
function openMarks(ctx: TickCtx): Map<string, EventRow> {
  const newest = new Map<string, EventRow>();
  const ended = new Set<number>();
  for (const e of ctx.store.eventsOfKind("tick.waiting-mark", "tick.waiting-clear")) {
    if (e.kind === "tick.waiting-mark") newest.set(String(e.data.card), e);
    else ended.add(Number(e.data.mark));
  }
  for (const [card, mark] of newest) if (ended.has(mark.id)) newest.delete(card);
  return newest;
}

/** The newest `tick.waiting-mark` of the card, with whether its episode is still open. */
const openMark = (ctx: TickCtx, card: string): EventRow | null => openMarks(ctx).get(card) ?? null;

const clearMark = (ctx: TickCtx, card: string, mark: EventRow, why: string): void => {
  ctx.store.appendEvent("tick.waiting-clear", { card, mark: mark.id, why });
};

/** Whether a verify of the card runs now. */
const verifyRunning = (ctx: Pick<TickCtx, "store">, card: string): boolean =>
  ctx.store.openVerifies(CardId.parse(card)).length > 0;

/** The one worker call that the verify read needs; a context without it cannot read a worker. */
export type LiveReads = {
  readonly seams?: {
    readonly worker: Pick<TickCtx["seams"]["worker"], "live"> &
      Partial<Pick<TickCtx["seams"]["worker"], "verifyLive">>;
  };
};

/**
 * Whether a verify of the card runs on the Engineer session's machine. HQ's own rows and live
 * marker show the HQ case; a worker is asked through `verify-live`. A string is the reason it could not be read.
 */
export async function liveOnHost(
  ctx: Pick<TickCtx, "store" | "life"> & LiveReads,
  row: SessionRow,
  card: string,
): Promise<boolean | string> {
  if (verifyRunning(ctx, card) || markerLive(ctx.life.lockDir, card)) return true;
  if (row.machine === HQ_MACHINE) return false;
  try {
    const call = ctx.seams?.worker.verifyLive;
    if (call === undefined) return `the host ${row.machine} could not be read`;
    const res = await call(row.machine, card);
    if (!res.ok) return `the host ${row.machine} could not be read: ${res.error.detail}`;
    if (res.value.result !== "live")
      return `the host ${row.machine} could not be read: ${res.value.reason}`;
    return res.value.running;
  } catch (e) {
    return `the host ${row.machine} could not be read: ${e instanceof Error ? e.message : String(e)}`;
  }
}

/** An unread host state may only be a busy host: it wakes the EM after two full windows. */
const unreadTooSoon = (live: boolean | string, age: number, ctx: TickCtx): boolean =>
  typeof live === "string" && age < 2 * tickWaitingWakeMin(ctx.config) * MINUTE_MS;

/**
 * Whether the runner reads a background command of the Engineer still running; null when the
 * activity cannot be read. The wake rule and the wait stop both read it here.
 */
export async function toolActivity(
  ctx: Pick<TickCtx, "life">,
  row: SessionRow,
): Promise<boolean | null> {
  try {
    const read = await runnerOf(row, ctx.life).activity(refOf(row));
    return read.ok ? read.value.tool_running : null;
  } catch {
    return null;
  }
}

/** A failed read is no job. */
const toolRunning = async (ctx: TickCtx, row: SessionRow): Promise<boolean> =>
  (await toolActivity(ctx, row)) === true;

const wakeText = (card: string, waited: number, unread: string | false, tool: boolean): string =>
  tool
    ? `${card}: the Engineer's turn ended ${waited} min ago and a background command of its own is still running. Check that command; this is not an HQ verify wait.`
    : `${card} finished and has waited ${waited} min for HQ verify: ${
        unread === false ? "no devd verify runs for it" : `the verify state is unknown (${unread})`
      }. Check why and start or tell the Engineer.`;

/** Whether a verify of the card was admitted after the mark, running or ended. */
const verifiedSince = (ctx: TickCtx, card: string, mark: EventRow): boolean =>
  ctx.store.eventsOfKind("verify.admitted").some((e) => e.data.card === card && e.id > mark.id);

/**
 * Whether devd state says the Engineer's turn ended with nothing owed to it: its Stop hook set
 * `idle_since`, no ask of it waits for an answer, and it made no `devd done` or `devd stuck`
 * in this attempt. The state decides; the pane text only names the report.
 */
function turnEnded(ctx: TickCtx, row: SessionRow): boolean {
  if (row.idle_since === null) return false;
  if (ctx.store.unansweredAsksFrom(heldBy(row)).length > 0) return false;
  const attempt = ctx.store.sessionAttempt(row.session_id);
  return !ctx.store
    .sessionEvents(row.session_id)
    .some((e) => (e.kind === "card.done" || e.kind === "card.blocked") && e.id > attempt);
}

/** The report of the Engineer's pane, or null when it reads work, a dialog or fails. */
async function readReport(ctx: TickCtx, row: SessionRow): Promise<string | null> {
  try {
    const pane = await runnerOf(row, ctx.life).pane(refOf(row), PANE_LINES);
    return pane.ok ? paneReport(pane.value) : null;
  } catch {
    return null;
  }
}

/** Whether the idle path already woke the EM for this idle turn of the session. */
const idleWoke = (ctx: TickCtx, row: SessionRow): boolean =>
  ctx.store
    .eventsOfKind("tick.idle-wake")
    .some((e) => e.data.session === row.session_id && e.data.idle_since === row.idle_since);

/**
 * Sends the one wake of an idle turn that is `tick.waiting_wake_min` old with no verify. It wakes
 * only when the pane reports a finished turn, not work, a dialog or a failed read. A pane episode of the card that woke since the same `idle_since` owns the wake, and an
 * open pane mark does not hold it back; once this wake is sent the pane wake stays silent, so the
 * EM gets one message per wait.
 */
async function idleWake(ctx: TickCtx, row: SessionRow, card: string): Promise<void> {
  const since = row.idle_since;
  if (since === null || !turnEnded(ctx, row) || idleWoke(ctx, row)) return;
  const now = ctx.life.clock.now();
  if (now - since < tickWaitingWakeMin(ctx.config) * MINUTE_MS) return;
  if (
    ctx.store.eventsOfKind("tick.waiting-wake").some((e) => e.data.card === card && e.at >= since)
  )
    return;
  if (ctx.store.eventsOfKind("verify.admitted").some((e) => e.data.card === card && e.at >= since))
    return;
  if (ctx.store.cardEvents(card).some((e) => e.kind === "card.moved" && e.at >= since)) return;
  // A pane that shows work, a dialog or fails to read is not a finished turn: no wake this tick.
  if ((await readReport(ctx, row)) === null) return;
  const live = await liveOnHost(ctx, row, card);
  if (live === true || unreadTooSoon(live, now - since, ctx)) return;
  const waited = Math.floor((now - since) / MINUTE_MS);
  const tool = await toolRunning(ctx, row);
  ctx.store.atomically(() => {
    // The reads above took time: a park made meanwhile stops the wake.
    if (isParked(ctx.store, card, row.project ?? undefined, ctx.config)) return;
    ctx.store.appendEvent("tick.idle-wake", {
      card,
      session: row.session_id,
      idle_since: since,
    });
    ctx.store.addDevdMessage({
      kind: "idle-wake",
      type: "message",
      from: "tick",
      to: "em",
      text: wakeText(card, waited, live === false ? false : live, tool),
    });
  });
}

/** Sends the one wake of an open episode when it is `tick.waiting_wake_min` old. */
async function wakeIfDue(
  ctx: TickCtx,
  row: SessionRow,
  card: string,
  mark: EventRow,
): Promise<void> {
  if (idleWoke(ctx, row)) {
    if (mark !== null && movedSince(ctx, card, mark)) clearMark(ctx, card, mark, "card moved");
    return;
  }
  const now = ctx.life.clock.now();
  const woke = ctx.store.eventsOfKind("tick.waiting-wake").some((e) => e.data.mark === mark.id);
  const minutes = tickWaitingWakeMin(ctx.config);
  if (woke || now - mark.at < minutes * MINUTE_MS) return;
  const live = await liveOnHost(ctx, row, card);
  if (live === true || unreadTooSoon(live, now - mark.at, ctx)) return;
  const waited = Math.floor((now - mark.at) / MINUTE_MS);
  const tool = await toolRunning(ctx, row);
  ctx.store.atomically(() => {
    // The host read took time: a park made meanwhile stops the wake.
    if (isParked(ctx.store, card, row.project ?? undefined, ctx.config)) return;
    ctx.store.appendEvent("tick.waiting-wake", { card, mark: mark.id });
    ctx.store.addDevdMessage({
      kind: "waiting-wake",
      type: "message",
      from: "tick",
      to: "em",
      text: wakeText(card, waited, live === false ? false : live, tool),
    });
  });
}

/** Whether the card moved after the mark was written. */
const movedSince = (ctx: TickCtx, card: string, mark: EventRow): boolean =>
  ctx.store
    .cardEvents(card)
    .some((e) => e.kind === "card.moved" && e.at >= mark.at && e.id > mark.id);

/** Clears the mark and reports true when a verify has started or runs for the card. */
function verifyStarted(ctx: TickCtx, card: string, mark: EventRow | null): boolean {
  const started = mark !== null && verifiedSince(ctx, card, mark);
  if (!started && !verifyRunning(ctx, card)) return false;
  if (mark !== null) clearMark(ctx, card, mark, "verify started");
  return true;
}

/** Runs one part of the rule under its own timing line, so a slow pass names the part. */
const part = <T>(ctx: TickCtx, row: SessionRow, name: string, body: () => Promise<T> | T) =>
  timed(ctx, `wakeWaiting.${name}`, row.project, body);

/** Handles the Engineer of one card: marks, clears or wakes. */
async function step(ctx: TickCtx, row: SessionRow, card: string): Promise<void> {
  const mark = await part(ctx, row, "readMark", () => openMark(ctx, card));
  if (await part(ctx, row, "verifyCheck", () => verifyStarted(ctx, card, mark))) return;
  await part(ctx, row, "idleWake", () => idleWake(ctx, row, card));
  // The idle wake owns this wait: nothing left to learn from the pane, so it costs no ssh call.
  if (idleWoke(ctx, row)) {
    if (mark !== null && movedSince(ctx, card, mark)) clearMark(ctx, card, mark, "card moved");
    return;
  }
  // A pane is read only after the state says the turn ended: it costs an ssh call on a worker.
  const ended = await part(ctx, row, "turnEnded", () => turnEnded(ctx, row));
  const report = ended ? await part(ctx, row, "readReport", () => readReport(ctx, row)) : null;
  if (mark !== null) {
    if (movedSince(ctx, card, mark)) return clearMark(ctx, card, mark, "card moved");
    if (report === null || episodeKey(card, report) !== mark.data.key)
      return clearMark(ctx, card, mark, "report gone");
    await part(ctx, row, "wakeIfDue", () => wakeIfDue(ctx, row, card, mark));
    return;
  }
  if (report === null) return;
  const key = episodeKey(card, report);
  const seen = ctx.store
    .eventsOfKind("tick.waiting-mark")
    .some((e) => e.data.card === card && e.data.key === key);
  if (!seen) ctx.store.appendEvent("tick.waiting-mark", { card, key });
}

/**
 * Rule: marks a running Engineer whose pane shows a done report while no `devd verify` runs
 * for its card, and wakes the EM once when the mark is `tick.waiting_wake_min` old. The clock
 * starts at the tick that first marks it. A new verify, work in the pane, a card move or a
 * gone session clears the mark; the same report never starts a second episode.
 */
export async function wakeWaitingEngineers(ctx: TickCtx, project: string): Promise<void> {
  const running = new Set<string>();
  for (const row of ctx.store.runningSessions()) {
    if (row.role !== "engineer" || row.card_id === null) continue;
    running.add(row.card_id);
    if (leftForLimitOf(ctx, row)) continue;
    if (row.project !== project || isParked(ctx.store, row.card_id, project, ctx.config)) continue;
    await step(ctx, row, row.card_id);
  }
  // One read: a clear written here ends only the mark of its own card, so the rest still hold.
  const open = openMarks(ctx);
  if (open.size === 0) return;
  await timed(ctx, "wakeWaiting.clearGone", project, () => {
    for (const [card, mark] of open)
      if (!running.has(card)) clearMark(ctx, card, mark, "session gone");
  });
}
