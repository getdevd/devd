/**
 * The per-day report of `devd metrics open-stuck`: the cards that were stuck for 4 hours or more,
 * and the asks to the owner. Pure: it reads rows of the store, nothing else.
 */

import { DAY_MS } from "./stuck.ts";

export interface OpenStuckEvent {
  readonly id: number;
  readonly at: number;
  readonly kind: string;
  readonly data: Readonly<Record<string, unknown>>;
}

export interface OpenStuckInput {
  readonly events: readonly OpenStuckEvent[];
  readonly sessions: readonly {
    readonly session_id: string;
    readonly role: string;
    readonly card_id?: string | null;
    readonly started_at: number;
  }[];
  /** One entry per `pmv_waits` row of any kind. */
  readonly waits: readonly { readonly card_id: string; readonly at: number }[];
  readonly messages: readonly {
    readonly type: string;
    readonly from_addr: string;
    readonly to_addr: string;
    readonly created_at: number;
    readonly escalated_from?: number | null | undefined;
  }[];
  /** Cards whose tracker state is the done or canceled name of their connection. */
  readonly trackerClosed: ReadonlySet<string>;
  readonly now: number;
  readonly days: number;
}

export type OpenStuckCause = "fail-no-wait" | "landed-no-verdict" | "engineer-idle" | "no-engineer";

export interface OpenStuckDay {
  day: string;
  stuck_count: number;
  stuck: { card: string; cause: OpenStuckCause }[];
  owner_asks: {
    total: number;
    direct: number;
    copies: number;
    by_sender: Record<string, number>;
  };
}

export interface OpenStuckReport {
  days: OpenStuckDay[];
}

const HOUR = 60 * 60 * 1000;
/** A card is stuck after this long with no event of its own. */
export const OPEN_STUCK_AFTER_MS = 4 * HOUR;

const dayStart = (t: number) => Math.floor(t / DAY_MS) * DAY_MS;
const cardOf = (e: OpenStuckEvent) => (typeof e.data.card === "string" ? e.data.card : null);
const latestAtOrBefore = (times: readonly number[], m: number): number =>
  times.reduce((best, t) => (t <= m && t > best ? t : best), Number.NEGATIVE_INFINITY);

interface CardHistory {
  moved: { at: number; id: number; state: string }[];
  landed: number[];
  verdicts: { at: number; id: number; verdict: string }[];
  waits: number[];
  sessions: SessionRec[];
}

type Stop = { at: number; exit: boolean };
type SessionRec = { starts: number[]; stops: Stop[] };

function applySessionEvent(e: OpenStuckEvent, rec: SessionRec): void {
  if (e.kind === "session.resume" || e.kind === "session.active") rec.starts.push(e.at);
  else if (e.kind === "session.idle") rec.stops.push({ at: e.at, exit: false });
  else if (e.kind === "session.exit") rec.stops.push({ at: e.at, exit: true });
}

function applyCardEvent(e: OpenStuckEvent, h: CardHistory): void {
  if (e.kind === "card.moved" && typeof e.data.state === "string")
    h.moved.push({ at: e.at, id: e.id, state: e.data.state });
  else if (e.kind === "card.landed") h.landed.push(e.at);
  else if (e.kind === "pmv.verdict")
    h.verdicts.push({ at: e.at, id: e.id, verdict: String(e.data.verdict) });
}

function applyEvent(
  e: OpenStuckEvent,
  of: (card: string) => CardHistory,
  bySession: ReadonlyMap<string, SessionRec>,
): void {
  const card = cardOf(e);
  if (card !== null) applyCardEvent(e, of(card));
  else if (typeof e.data.session === "string") {
    const rec = bySession.get(e.data.session);
    if (rec !== undefined) applySessionEvent(e, rec);
  }
}

function historyOf(input: OpenStuckInput): Map<string, CardHistory> {
  const cards = new Map<string, CardHistory>();
  const of = (card: string) => {
    let h = cards.get(card);
    if (h === undefined) {
      h = { moved: [], landed: [], verdicts: [], waits: [], sessions: [] };
      cards.set(card, h);
    }
    return h;
  };
  const bySession = new Map<string, SessionRec>();
  for (const s of input.sessions) {
    if (s.role !== "engineer" || typeof s.card_id !== "string") continue;
    const stops: Stop[] = [];
    const rec = { starts: [s.started_at], stops };
    bySession.set(s.session_id, rec);
    of(s.card_id).sessions.push(rec);
  }
  const events = [...input.events].sort((a, b) => a.at - b.at || a.id - b.id);
  for (const e of events) applyEvent(e, of, bySession);
  for (const w of input.waits) of(w.card_id).waits.push(w.at);
  return cards;
}

/** "working", "idle" (not exited) or "exited" for an Engineer session at `m`; null before it began. */
function sessionStateAt(s: SessionRec, m: number): "working" | "idle" | "exited" | null {
  const start = latestAtOrBefore(s.starts, m);
  if (start === Number.NEGATIVE_INFINITY) return null;
  let stop: Stop | null = null;
  for (const x of s.stops) if (x.at <= m && (stop === null || x.at >= stop.at)) stop = x;
  if (stop === null || start > stop.at) return "working";
  return stop.exit ? "exited" : "idle";
}

/** Cause at moment `m` when the card is stuck, or null when it is not. */
function stuckCauseAt(h: CardHistory, m: number): OpenStuckCause | null {
  let state: string | undefined;
  for (const mv of h.moved) if (mv.at <= m) state = mv.state;
  if (state !== "in_progress" && state !== "in_review") return null;
  const landedAt = latestAtOrBefore(h.landed, m);
  const verdict = h.verdicts.filter((v) => v.at <= m && v.at > landedAt).at(-1);
  const lastOwn = Math.max(
    ...h.moved.map((x) => x.at).filter((t) => t <= m),
    landedAt,
    ...h.verdicts.map((v) => v.at).filter((t) => t <= m),
  );
  if (m - lastOwn < OPEN_STUCK_AFTER_MS) return null;
  const states = h.sessions.map((s) => sessionStateAt(s, m));
  if (states.includes("working")) return null;
  if (h.waits.some((t) => t >= landedAt && t <= m)) return null;
  if (landedAt !== Number.NEGATIVE_INFINITY) {
    if (verdict === undefined) return "landed-no-verdict";
    if (verdict.verdict === "FAIL") return "fail-no-wait";
  }
  return states.includes("idle") ? "engineer-idle" : "no-engineer";
}

interface Span {
  from: number;
  to: number;
  cause: OpenStuckCause;
}

function spansOf(h: CardHistory, closedInTracker: boolean, now: number): Span[] {
  const marks = new Set<number>();
  const own = [...h.moved.map((x) => x.at), ...h.landed, ...h.verdicts.map((v) => v.at)];
  for (const t of own) {
    marks.add(t);
    marks.add(t + OPEN_STUCK_AFTER_MS);
  }
  for (const t of h.waits) marks.add(t);
  for (const s of h.sessions) {
    for (const t of s.starts) marks.add(t);
    for (const x of s.stops) marks.add(x.at);
  }
  const times = [...marks].filter((t) => t <= now).sort((a, b) => a - b);
  const spans: Span[] = [];
  times.forEach((t, i) => {
    const cause = stuckCauseAt(h, t);
    if (cause === null) return;
    spans.push({ from: t, to: times[i + 1] ?? Number.POSITIVE_INFINITY, cause });
  });
  // A card closed only in the tracker has no known close time: the current day is left out.
  const closedDone = h.moved.some((x) => x.state === "done" || x.state === "canceled");
  if (closedInTracker && !closedDone) {
    const cutoff = dayStart(now);
    return spans.map((s) => ({ ...s, to: Math.min(s.to, cutoff) })).filter((s) => s.to > s.from);
  }
  return spans;
}

const fmtDay = (t: number) => new Date(t).toISOString().slice(0, 10);

export function buildOpenStuckReport(input: OpenStuckInput): OpenStuckReport {
  const histories = historyOf(input);
  const spans = [...histories]
    .map(([card, h]) => ({ card, spans: spansOf(h, input.trackerClosed.has(card), input.now) }))
    .filter((c) => c.spans.length > 0)
    .sort((a, b) => a.card.localeCompare(b.card));
  const days: OpenStuckDay[] = [];
  const today = dayStart(input.now);
  for (let i = input.days - 1; i >= 0; i--) {
    const from = today - i * DAY_MS;
    const to = from + DAY_MS;
    const stuck: OpenStuckDay["stuck"] = [];
    for (const c of spans) {
      const hit = c.spans.find((s) => s.from < to && s.to > from);
      if (hit !== undefined) stuck.push({ card: c.card, cause: hit.cause });
    }
    const asks = input.messages.filter(
      (m) => m.type === "ask" && m.to_addr === "owner" && m.created_at >= from && m.created_at < to,
    );
    const by_sender: Record<string, number> = {};
    for (const m of asks) {
      const role = m.from_addr.split(":")[0] ?? m.from_addr;
      by_sender[role] = (by_sender[role] ?? 0) + 1;
    }
    const copies = asks.filter((m) => m.escalated_from != null).length;
    days.push({
      day: fmtDay(from),
      stuck_count: stuck.length,
      stuck,
      owner_asks: { total: asks.length, direct: asks.length - copies, copies, by_sender },
    });
  }
  return { days };
}

export function renderOpenStuckText(report: OpenStuckReport): string {
  const lines: string[] = [];
  for (const d of report.days) {
    const cards = d.stuck.map((s) => `${s.card} (${s.cause})`).join(", ");
    const senders = Object.entries(d.owner_asks.by_sender)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k} ${v}`)
      .join(", ");
    lines.push(
      `${d.day}: stuck ${d.stuck_count}${cards ? `: ${cards}` : ""}; owner asks ${d.owner_asks.total} (direct ${d.owner_asks.direct}, copies ${d.owner_asks.copies})${senders ? `; by sender ${senders}` : ""}`,
    );
  }
  return `${lines.join("\n")}\n`;
}
