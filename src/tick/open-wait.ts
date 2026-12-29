import { type EventRow, KeptKey, type Store } from "../core/store.ts";
import { type StopCondition, stopConditionOf } from "../core/wait-until.ts";

/** One stop of a session for a wait or a block: a stop clears the row's wait, so the event keeps it. */
export type WaitStop = {
  readonly id: number;
  readonly at: number;
  readonly session: string;
  readonly card: string;
  readonly project: string | null;
  /** When the stated duration ends; null when the stop stated none (not 0). */
  readonly until: number | null;
  readonly reason: string;
  /** The rule that stopped the session: `waiting` or `blocked`. */
  readonly rule: string;
  /** The typed condition; null on a stop from before conditions were typed. */
  readonly condition: StopCondition | null;
  /** When the wait began; null on an event from before it was kept. */
  readonly started: number | null;
  /** True when the exit of a verifier wrote the stop. */
  readonly hand: boolean;
  /** True once the session has exited for this stop. An intent for a live session is not yet exited. */
  readonly exited: boolean;
};

const numberOrNull = (v: unknown): number | null => (typeof v === "number" ? v : null);

function stopOf(e: EventRow, exited: boolean): WaitStop {
  const hand = e.data.hand === true;
  return {
    id: e.id,
    at: e.at,
    session: String(e.data.session),
    card: String(e.data.card),
    project: typeof e.data.project === "string" ? e.data.project : null,
    until: numberOrNull(e.data.until),
    reason: String(e.data.reason),
    rule: typeof e.data.rule === "string" ? e.data.rule : "waiting",
    // A condition kept as text by an older build is not typed: the stop is legacy.
    condition: stopConditionOf(e.data.condition),
    started: numberOrNull(e.data.started),
    hand,
    exited,
  };
}

/**
 * True when the session exited for the stop. A stop of an older build has no `rule`: its writer
 * ran after the exit, so it counts as exited. A new stop is an intent written before the stop, so
 * its exit must come after it and carry its rule.
 */
function exitedFor(store: Store, e: EventRow): boolean {
  if (e.data.rule === undefined && e.data.hand !== true) return true;
  const exit = store.eventWhere("session.exit", { session: String(e.data.session) }, "newest");
  if (exit === null || exit.id < e.id) return false;
  if (e.data.hand === true || e.data.rule === "exit") return true;
  // A stop for a wait counts whatever rule the exit carries: a session that ends on its own is held too.
  return e.data.rule === "blocked" ? exit.data.reason === "blocked" : true;
}

/** The newest stop event of each session that no older build's `tick.wait-resume` has closed. */
function newestStops(store: Store): Map<string, EventRow> {
  const newest = new Map<string, EventRow>();
  for (const e of store.eventsOfKind("tick.wait-stop", "tick.wait-resume")) {
    const session = String(e.data.session);
    if (e.kind === "tick.wait-resume") newest.delete(session);
    else newest.set(session, e);
  }
  return newest;
}

/** The ids of the stops that a `session.resume` after the first of them answered. */
function resumedStops(store: Store, first: number): Set<number> {
  const resumed = new Set<number>();
  for (const r of store.eventsOfKind({ after: first - 1 }, "session.resume"))
    if (typeof r.data.stop === "number") resumed.add(r.data.stop);
  return resumed;
}

/** The newest session of each card, by kind of session: a stop of an older one is over. */
function latestSessions(store: Store): Map<string, string> {
  const latest = new Map<string, string>();
  for (const r of store.listSessions())
    if (r.card_id !== null) latest.set(`${r.card_id}|${r.verifier === true}`, r.session_id);
  return latest;
}

const OPEN_WAIT_STOPS = new KeptKey<Map<string, WaitStop>>("openWaitStops");

/**
 * The newest wait stop of each session that is open. A stop is closed by a `session.resume` that
 * carries its id, by a `tick.stop-closed` of the tick, by a `tick.wait-resume` of an older build, and by a newer session of its card.
 */
export function openWaitStops(ctx: { readonly store: Store }): Map<string, WaitStop> {
  const { store } = ctx;
  return new Map(store.keptUntilWrite(OPEN_WAIT_STOPS, () => readOpenWaitStops(store)));
}

function readOpenWaitStops(store: Store): Map<string, WaitStop> {
  const newest = newestStops(store);
  const open = new Map<string, WaitStop>();
  if (newest.size === 0) return open;
  const resumed = resumedStops(store, Math.min(...[...newest.values()].map((e) => e.id)));
  const latest = latestSessions(store);
  const closed = new Set<number>();
  for (const c of store.eventsOfKind("tick.stop-closed"))
    if (typeof c.data.stop === "number") closed.add(c.data.stop);
  for (const [session, e] of newest) {
    const row = store.getSession(session);
    const card = row?.card_id ?? null;
    const superseded = card !== null && latest.get(`${card}|${row?.verifier === true}`) !== session;
    // A card end closes the waits of its sessions: an ended session has no open stop.
    if (
      resumed.has(e.id) ||
      closed.has(e.id) ||
      row === null ||
      row.state === "ended" ||
      superseded
    )
      continue;
    open.set(session, stopOf(e, exitedFor(store, e)));
  }
  return open;
}

/**
 * The typed stops of a live session that a newer stop of the same session replaced, and that no
 * resume or close answered. The session is held by the newer stop, so these are never resumed:
 * the tick names each one with a hold once its condition holds.
 */
export function replacedStops(ctx: { readonly store: Store }): WaitStop[] {
  const { store } = ctx;
  const events = store.eventsOfKind("tick.wait-stop", "tick.wait-resume");
  const newest = newestStops(store);
  const older = events.filter(
    (e) =>
      e.kind === "tick.wait-stop" &&
      stopConditionOf(e.data.condition) !== null &&
      e.id < (newest.get(String(e.data.session))?.id ?? 0),
  );
  if (older.length === 0) return [];
  const resumed = resumedStops(store, Math.min(...older.map((e) => e.id)));
  const closed = new Set<number>();
  for (const c of store.eventsOfKind("tick.stop-closed"))
    if (typeof c.data.stop === "number") closed.add(c.data.stop);
  return older
    .filter((e) => {
      const row = store.getSession(String(e.data.session));
      return !resumed.has(e.id) && !closed.has(e.id) && row !== null && row.state !== "ended";
    })
    .map((e) => stopOf(e, exitedFor(store, e)));
}

/**
 * The ask that `session` waits on for a reply, or null. It is read from the stored wait of a
 * live session, or from the open stop of a session the tick has already stopped.
 */
export function openReplyAsk(store: Store, session: string): number | null {
  const stored = /^reply:([1-9]\d*)$/.exec(store.getSession(session)?.wait_until ?? "");
  if (stored !== null) return Number(stored[1]);
  const stop = openWaitStops({ store }).get(session);
  return stop?.condition?.kind === "reply" ? Number(stop.condition.ref) : null;
}

/**
 * The cards whose newest verifier was stopped for a wait that no resume has answered. It reads
 * the open stops once; `openWaitStops` keeps only the newest session of each card and kind.
 */
export function waitingVerifierCards(ctx: { readonly store: Store }): Set<string> {
  const { store } = ctx;
  const cards = new Set<string>();
  for (const session of openWaitStops(ctx).keys()) {
    const row = store.getSession(session);
    if (row?.verifier === true && row.card_id !== null) cards.add(row.card_id);
  }
  return cards;
}

/** True while the card's newest verifier was stopped for a wait that no resume has answered. */
export function verifierWaits(ctx: { readonly store: Store }, card: string): boolean {
  return waitingVerifierCards(ctx).has(card);
}
