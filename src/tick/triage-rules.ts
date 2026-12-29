import type { SessionRow, Store } from "../core/store.ts";

const MINUTE_MS = 60_000;
/** How long a pane must stay unchanged before the triage model may read it. */
const IDLE_MS = 2 * MINUTE_MS;
const BUSY_LINES = 6;
const BUSY_WORDS = "esc to interrupt";
const SCREEN_LINES = 30;

/** What code says of a pane it can name without the model. */
export type KnownScreen = { readonly state: "asking" | "stuck"; readonly reason: string };

/**
 * True when the pane has kept the hash its stall record holds for 2 minutes and shows no tool
 * line in its last 6 lines. The stall check updates the record before this runs, so a changed
 * or busy pane starts its 2 minutes again.
 */
export function idle(
  rec: { readonly paneHash: string; readonly since: number } | null,
  pane: { readonly hash: string; readonly lines: readonly string[] },
  now: number,
): boolean {
  if (rec === null || rec.paneHash !== pane.hash || now - rec.since < IDLE_MS) return false;
  return !pane.lines.slice(-BUSY_LINES).some((l) => l.includes(BUSY_WORDS));
}

/**
 * True when the store already explains why the session waits: it has an unanswered ask, a
 * pending message, it sent the newest message it took part in, or its card was blocked after
 * it started.
 */
export function knownState(store: Store, row: SessionRow): boolean {
  const addrs = [...new Set([row.session_id, row.name])];
  if (store.unansweredAsksFrom(addrs).length > 0) return true;
  if (store.pendingMessages(addrs).length > 0) return true;
  if (store.spokeLast(addrs)) return true;
  if (row.card_id === null) return false;
  return store.cardEventsOfKind(row.card_id, "card.blocked").some((e) => e.at >= row.started_at);
}

const LOST_API = [
  "API Error",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "API server unreachable",
  "Please run /login",
  "OAuth token has expired",
];

/**
 * The state code gives a pane it knows: a lost API connection or login, or unsent text.
 * `draft` is true when the box holds typed text (see `paneHoldsDraft`); a dim suggestion is no draft.
 */
export function knownScreen(lines: readonly string[], draft: boolean): KnownScreen | null {
  if (lines.slice(-SCREEN_LINES).some((l) => LOST_API.some((w) => l.includes(w))))
    return { state: "stuck", reason: "lost API connection or login" };
  return draft ? { state: "asking", reason: "text is waiting unsent at the prompt" } : null;
}
