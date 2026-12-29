/**
 * The per-card timeline and the slot totals of `devd metrics timeline`. Pure: it reads
 * event rows, nothing else, so a test needs no store.
 */

export interface TimelineEvent {
  readonly id: number;
  readonly at: number;
  readonly kind: string;
  readonly data: Readonly<Record<string, unknown>>;
}

export interface TimelineInput {
  readonly events: readonly TimelineEvent[];
  readonly now: number;
  readonly windowMs: number;
  readonly engineerCap: number;
  /** The sessions of the store; a `gone` one closes its idle span when it ends. */
  readonly sessions?: readonly {
    readonly session_id: string;
    readonly status: string;
    readonly role: string;
    readonly started_at?: number;
  }[];
}

export interface CallTotals {
  count: number;
  duration_s: number;
}

export interface CardTimeline {
  card: string;
  changes: { at: number; state: string }[];
  /** Null when the card has no ready move: 0 s would read as a measurement. */
  ready_wait_s: number | null;
  /** True when a wait for an Engineer has not ended yet. */
  open: boolean;
  landed: boolean;
  verify: CallTotals;
  review: CallTotals;
  pmv: CallTotals;
}

export interface IdleSpan {
  session: string;
  from: number;
  /** Null while the session is still idle at `now`. */
  to: number | null;
  /** Why it went idle; an event with no reason reads as `message`. */
  reason: string;
  /** The whole minutes from `from` to `to`, or to `now` for a running session. */
  idle_minutes: number;
  /** True when a gone session has no exit event, so its end is a guess or unknown. */
  idle_unknown: boolean;
}

export interface Timeline {
  since: number;
  idle_spans: IdleSpan[];
  now: number;
  cards: CardTimeline[];
  landed_per_slot_day: number;
  idle_slot_minutes: number;
  ready_wait_mean_s: number;
  coverage: {
    complete_join: boolean;
    unmatched_session_ids: number;
    unattributed_marks: number;
    limitations: string;
  };
  assumptions: {
    engineer_cap: number;
    idle_slot_minutes: string;
    landed_per_slot_day: string;
  };
}

const DAY = 24 * 60 * 60 * 1000;
const MINUTE = 60_000;
const CALL_KINDS: ReadonlyMap<string, "verify" | "review" | "pmv"> = new Map([
  ["verify.attempt", "verify"],
  ["review.call", "review"],
  ["pmv.call", "pmv"],
]);

interface Wait {
  card: string;
  from: number;
  to: number;
  open: boolean;
}

const cardOf = (e: TimelineEvent) => (typeof e.data.card === "string" ? e.data.card : null);
const byOrder = (a: TimelineEvent, b: TimelineEvent) => a.at - b.at || a.id - b.id;

function newCard(card: string): CardTimeline {
  return {
    card,
    changes: [],
    ready_wait_s: null,
    open: false,
    landed: false,
    verify: { count: 0, duration_s: 0 },
    review: { count: 0, duration_s: 0 },
    pmv: { count: 0, duration_s: 0 },
  };
}

/** The waits: ready to the next move to in progress, or to now when still open. */
function readyWaits(events: readonly TimelineEvent[], now: number): Wait[] {
  const waits: Wait[] = [];
  const readySince = new Map<string, number>();
  for (const e of events) {
    const card = cardOf(e);
    if (e.kind !== "card.moved" || card === null) continue;
    const began = readySince.get(card);
    if (e.data.state === "ready" || e.data.state === "todo") {
      if (began === undefined) readySince.set(card, e.at);
    } else if (e.data.state === "in_progress" && began !== undefined) {
      waits.push({ card, from: began, to: e.at, open: false });
      readySince.delete(card);
    }
  }
  for (const [card, from] of readySince) waits.push({ card, from, to: now, open: true });
  return waits;
}

/** Replay observed marks for retained engineer IDs, including carry-in. */
function engineerSteps(
  events: readonly TimelineEvent[],
  sessions: NonNullable<TimelineInput["sessions"]>,
) {
  const roles = new Map(sessions.map((s) => [s.session_id, s.role]));
  const steps: [number, number][] = [];
  const active = new Set<string>();
  const unmatched = new Set<string>();
  let unattributed = 0;
  for (const e of events) {
    if (e.kind !== "session.active" && e.kind !== "session.idle" && e.kind !== "session.exit")
      continue;
    const id = e.data.session;
    if (typeof id !== "string" || id.length === 0) {
      unattributed++;
      continue;
    }
    const role = roles.get(id);
    if (role === undefined) {
      unmatched.add(id);
      continue;
    }
    if (role !== "engineer") continue;
    if (e.kind === "session.active") active.add(id);
    else active.delete(id);
    steps.push([e.at, active.size]);
  }
  return { steps, unmatched: unmatched.size, unattributed };
}

/** The idle spans that end at or after `since`: a `session.idle` to the next `session.active`. */
function idleSpans(
  events: readonly TimelineEvent[],
  since: number,
  now: number,
  gone: ReadonlySet<string>,
  eventless: readonly IdleSpan[],
): IdleSpan[] {
  const spans: IdleSpan[] = [];
  const open = new Map<string, IdleSpan>();
  for (const e of events) {
    const session = e.data.session;
    if (typeof session !== "string") continue;
    if (e.kind === "session.idle" && !open.has(session)) {
      const reason = typeof e.data.reason === "string" ? e.data.reason : "message";
      const span: IdleSpan = {
        session,
        from: e.at,
        to: null,
        reason,
        idle_minutes: 0,
        idle_unknown: false,
      };
      open.set(session, span);
      spans.push(span);
    } else if (e.kind === "session.active") {
      const span = open.get(session);
      if (span !== undefined) span.to = e.at;
      open.delete(session);
    }
  }
  for (const span of spans) closeSpan(span, events, now, gone);
  spans.push(...eventless);
  return spans.filter((s) => s.to === null || s.to >= since);
}

/** Sets the minutes of a span; a gone session's open span ends at its exit or last event. */
function closeSpan(
  span: IdleSpan,
  events: readonly TimelineEvent[],
  now: number,
  gone: ReadonlySet<string>,
): void {
  let end = span.to ?? now;
  if (span.to === null) {
    const own = events.filter((e) => e.data.session === span.session);
    const exit = own.find((e) => e.kind === "session.exit");
    if (exit !== undefined) {
      span.to = end = exit.at;
    } else if (gone.has(span.session)) {
      span.idle_unknown = true;
      span.to = end = own.at(-1)?.at ?? span.from;
    }
  }
  span.idle_minutes = Math.max(0, Math.floor((end - span.from) / MINUTE));
}

/** The minutes of [since, now] with a waiting card and fewer active Engineers than the cap. */
function idleMinutes(
  waits: readonly Wait[],
  steps: readonly [number, number][],
  since: number,
  now: number,
  cap: number,
): number {
  const marks = new Set<number>([since, now]);
  for (const t of [...waits.flatMap((w) => [w.from, w.to]), ...steps.map(([at]) => at)])
    if (t > since && t < now) marks.add(t);
  const points = [...marks].sort((a, b) => a - b);
  const activeAt = (t: number) => steps.filter(([at]) => at <= t).at(-1)?.[1] ?? 0;
  let idleMs = 0;
  for (let i = 0; i + 1 < points.length; i++) {
    const a = points[i] ?? since;
    const b = points[i + 1] ?? now;
    if (waits.some((w) => w.from <= a && w.to >= b) && activeAt(a) < cap) idleMs += b - a;
  }
  return Math.floor(idleMs / MINUTE);
}

/** Adds the in-window state changes, landings and calls to the card rows; returns the landings. */
function tally(
  events: readonly TimelineEvent[],
  since: number,
  cardRow: (card: string) => CardTimeline,
): number {
  let landed = 0;
  for (const e of events) {
    const card = cardOf(e);
    if (card === null || e.at < since) continue;
    const kind = CALL_KINDS.get(e.kind);
    if (e.kind === "card.moved") {
      cardRow(card).changes.push({ at: e.at, state: String(e.data.state) });
    } else if (e.kind === "card.landed") {
      landed += 1;
      cardRow(card).landed = true;
    } else if (kind !== undefined) {
      const totals = cardRow(card)[kind];
      const ms = e.data.duration_ms;
      totals.count += 1;
      totals.duration_s += typeof ms === "number" && Number.isFinite(ms) ? ms / 1000 : 0;
    }
  }
  return landed;
}

export function buildTimeline(input: TimelineInput): Timeline {
  const { now, windowMs, engineerCap } = input;
  const since = now - windowMs;
  const events = input.events.filter((e) => e.at <= now).sort(byOrder);
  const inWindow = (at: number) => at >= since;
  const clip = (from: number, to: number) => Math.max(0, Math.min(to, now) - Math.max(from, since));

  const cards = new Map<string, CardTimeline>();
  const cardRow = (card: string): CardTimeline => {
    const row = cards.get(card) ?? newCard(card);
    cards.set(card, row);
    return row;
  };

  const goneRows = (input.sessions ?? []).filter((s) => s.status === "gone");
  const seen = new Set(events.map((e) => e.data.session));
  // A gone session with no event at all has no idle start: 0 minutes, and unknown.
  const eventless: IdleSpan[] = goneRows
    .filter((s) => !seen.has(s.session_id))
    .map((s) => ({
      session: s.session_id,
      from: s.started_at ?? now,
      to: s.started_at ?? now,
      reason: "unknown",
      idle_minutes: 0,
      idle_unknown: true,
    }));

  const activity = engineerSteps(events, input.sessions ?? []);
  const landed = tally(events, since, cardRow);

  const waits = readyWaits(events, now);
  const clipped: number[] = [];
  for (const w of waits) {
    const ms = clip(w.from, w.to);
    if (ms <= 0 && !(w.open && inWindow(w.from))) continue;
    clipped.push(ms);
    const row = cardRow(w.card);
    row.ready_wait_s = (row.ready_wait_s ?? 0) + ms / 1000;
    row.open = row.open || w.open;
  }
  for (const row of cards.values())
    if (row.ready_wait_s !== null) row.ready_wait_s = Math.floor(row.ready_wait_s);

  const mean = clipped.length === 0 ? 0 : clipped.reduce((n, ms) => n + ms, 0) / clipped.length;
  return {
    since,
    idle_spans: idleSpans(
      events,
      since,
      now,
      new Set(goneRows.map((s) => s.session_id)),
      eventless,
    ),
    now,
    cards: [...cards.values()].sort((a, b) => a.card.localeCompare(b.card)),
    landed_per_slot_day: landed / ((engineerCap * windowMs) / DAY),
    idle_slot_minutes: idleMinutes(waits, activity.steps, since, now, engineerCap),
    ready_wait_mean_s: Math.floor(mean / 1000),
    coverage: {
      complete_join: activity.unmatched === 0 && activity.unattributed === 0,
      unmatched_session_ids: activity.unmatched,
      unattributed_marks: activity.unattributed,
      limitations:
        "A complete join does not prove older events or pruned records were retained. Old records may predate activity instrumentation. Missing active or exit marks can skew counts either way; launch and resume do not imply activation. No events do not prove absence of activity.",
    },
    assumptions: {
      engineer_cap: engineerCap,
      idle_slot_minutes:
        "Minutes with a waiting card and any free slot under the current global cap, based on observed active marks; not unused slot-minutes, actual occupancy, or machine availability.",
      landed_per_slot_day:
        "Landing event count divided by the current global cap and window, not historical per-machine capacity. The cap is assumed across the window, not a historical fact.",
    },
  };
}
