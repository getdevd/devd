/**
 * The per-day report of `devd metrics blockers`: blockers opened and closed, the time to close,
 * how they closed, who escalated, the missed deadlines, the deliveries and the manual unblocks.
 * Pure: it reads events only, so it gives the days before the blocker table too.
 */

export interface BlockerEvent {
  readonly id: number;
  readonly at: number;
  readonly kind: string;
  readonly data: Readonly<Record<string, unknown>>;
}

const DAY_MS = 86_400_000;

export type BlockerDay = {
  readonly day: string;
  readonly opened: number;
  readonly closed: number;
  readonly median_minutes_to_close: number | null;
  readonly closed_by_self: number;
  readonly closed_by_tl_fix: number;
  readonly escalations_by_tl: number;
  readonly escalations_missing_capability: number;
  readonly escalations_two_misses: number;
  readonly deadline_misses: number;
  readonly deliveries_to_tl: number;
  readonly deliveries_to_em: number;
  readonly manual_unblocks: number;
  /** The ids this day counted, so one blocker can be traced into the totals. */
  readonly opened_ids: readonly number[];
  readonly closed_ids: readonly number[];
};

type Mutable = {
  -readonly [K in keyof BlockerDay]: BlockerDay[K];
};

const num = (v: unknown): number | null => (typeof v === "number" ? v : null);

const dayOf = (at: number): string =>
  new Date(Math.floor(at / DAY_MS) * DAY_MS).toISOString().slice(0, 10);

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const value =
    sorted.length % 2 === 1
      ? (sorted[mid] ?? 0)
      : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
  return Math.round(value * 10) / 10;
}

/**
 * True for a manual unblock: a `verify.reopened` that the tick did not make, or a `card.override`
 * of any action. A `session.resume` that carries the id of a `card.override` is that same act.
 */
export function isManualUnblock(e: BlockerEvent): boolean {
  if (e.kind === "verify.reopened") return e.data.by !== "tick";
  return e.kind === "card.override";
}

const emptyDay = (day: string): Mutable => ({
  day,
  opened: 0,
  closed: 0,
  median_minutes_to_close: null,
  closed_by_self: 0,
  closed_by_tl_fix: 0,
  escalations_by_tl: 0,
  escalations_missing_capability: 0,
  escalations_two_misses: 0,
  deadline_misses: 0,
  deliveries_to_tl: 0,
  deliveries_to_em: 0,
  manual_unblocks: 0,
  opened_ids: [],
  closed_ids: [],
});

function countEscalation(r: Mutable, reason: unknown): void {
  if (reason === "missing-capability") r.escalations_missing_capability++;
  else if (reason === "missed-two-deadlines") r.escalations_two_misses++;
  else r.escalations_by_tl++;
}

function countClose(
  r: Mutable,
  e: BlockerEvent,
  id: number,
  since: number | undefined,
): number | null {
  r.closed++;
  r.closed_ids = [...r.closed_ids, id];
  if (e.data.kind === "self") r.closed_by_self++;
  if (e.data.kind === "tl-fix") r.closed_by_tl_fix++;
  return since === undefined ? null : (e.at - since) / 60_000;
}

/** Counts one event on its day; returns the minutes to close when it closed a blocker. */
function countEvent(r: Mutable, e: BlockerEvent, since: Map<number, number>): number | null {
  const id = num(e.data.blocker);
  if (e.kind === "blocker.opened" && id !== null) {
    r.opened++;
    r.opened_ids = [...r.opened_ids, id];
  } else if (e.kind === "blocker.closed" && id !== null) {
    return countClose(r, e, id, since.get(id));
  } else if (e.kind === "blocker.escalated") countEscalation(r, e.data.reason);
  else if (e.kind === "blocker.missed") r.deadline_misses++;
  else if (e.kind === "blocker.delivered") {
    if (e.data.to === "em") r.deliveries_to_em++;
    else r.deliveries_to_tl++;
  } else if (isManualUnblock(e)) r.manual_unblocks++;
  return null;
}

/** The report, one row for each UTC day that has an event of the measure, oldest first. */
export function buildBlockerReport(events: readonly BlockerEvent[]): BlockerDay[] {
  const opened = new Map<number, number>();
  for (const e of events) if (e.kind === "blocker.opened") opened.set(Number(e.data.blocker), e.at);
  const days = new Map<string, Mutable>();
  const times = new Map<string, number[]>();
  for (const e of events) {
    if (!e.kind.startsWith("blocker.") && !isManualUnblock(e)) continue;
    const day = dayOf(e.at);
    const r = days.get(day) ?? emptyDay(day);
    days.set(day, r);
    const minutes = countEvent(r, e, opened);
    if (minutes !== null) times.set(day, [...(times.get(day) ?? []), minutes]);
  }
  for (const r of days.values()) r.median_minutes_to_close = median(times.get(r.day) ?? []);
  return [...days.values()].sort((a, b) => (a.day < b.day ? -1 : 1));
}

/** The text of the report: one line for each day. */
export function renderBlockerText(days: readonly BlockerDay[]): string {
  if (days.length === 0) return "no blocker events\n";
  return `${days
    .map(
      (d) =>
        `${d.day} opened ${d.opened} closed ${d.closed} (self ${d.closed_by_self}, tl fix ${d.closed_by_tl_fix}) median ${d.median_minutes_to_close ?? "-"} min; escalated by tl ${d.escalations_by_tl}, missing ${d.escalations_missing_capability}, two misses ${d.escalations_two_misses}; misses ${d.deadline_misses}; deliveries tl ${d.deliveries_to_tl} em ${d.deliveries_to_em}; manual unblocks ${d.manual_unblocks}`,
    )
    .join("\n")}\n`;
}
