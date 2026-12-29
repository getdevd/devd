/**
 * Counts, for each UTC day, the landed cards that sit without progress and the messages that
 * reach the owner. Pure: it reads rows and events, nothing else.
 */

import type { TimeEvent } from "./time.ts";

export const DAY_MS = 24 * 60 * 60_000;

type Shape = "slot-held-merged" | "fail-idle" | "passed-unfinished" | "landed-unchecked";
const SHAPES: readonly Shape[] = [
  "slot-held-merged",
  "fail-idle",
  "passed-unfinished",
  "landed-unchecked",
];

export interface StuckSession {
  readonly session_id: string;
  readonly role: string;
  readonly card_id: string | null;
  readonly started_at: number;
}

export interface StuckMessage {
  readonly type: string;
  readonly from_addr: string;
  readonly to_addr: string;
  readonly text: string;
  readonly reply_to: number | null;
  readonly created_at: number;
  readonly escalated_from?: number | null | undefined;
}

export interface StuckInput {
  readonly events: readonly TimeEvent[];
  readonly sessions: readonly StuckSession[];
  readonly messages: readonly StuckMessage[];
  /** Keys `<connection>:<card>` of cards the tracker holds in Done or Canceled now. */
  readonly closedNow: ReadonlySet<string>;
  readonly now: number;
  readonly days: number;
  readonly thresholdMs: number;
}

interface DayReport {
  readonly day: string;
  readonly stuck: { readonly total: number; readonly by_shape: Record<Shape, number> };
  readonly cards: Record<Shape, string[]>;
  readonly asks: number;
  readonly escalated: number;
  readonly tells: Record<string, number>;
}

export interface StuckReport {
  readonly days: DayReport[];
  readonly notes: string[];
}

const NOTES = [
  "slot-held-merged can undercount past days: a gone session row that was pruned has no start time.",
  "A late verdict for an earlier commit that arrives after a rerun landing counts for the rerun.",
  "Today's figures drop cards the tracker holds in Done or Canceled; past days use events only.",
];

const TELL_CAUSES: readonly string[] = [
  "blocked-tick",
  "blocked-audit",
  "blocked-other",
  "poll",
  "devd",
  "other",
];

function tellCause(m: StuckMessage): string {
  if (m.text.startsWith("BLOCKED: devd tick")) return "blocked-tick";
  if (m.text.startsWith("BLOCKED: devd audit")) return "blocked-audit";
  if (m.text.startsWith("BLOCKED:")) return "blocked-other";
  if (m.from_addr === "poll") return "poll";
  if (m.from_addr === "devd") return "devd";
  return "other";
}

const cardOf = (e: TimeEvent) => (typeof e.data.card === "string" ? e.data.card : null);
const sessionOf = (e: TimeEvent) => (typeof e.data.session === "string" ? e.data.session : null);

type CardEvents = {
  landed: TimeEvent[];
  finished: TimeEvent[];
  verdicts: TimeEvent[];
  waits: TimeEvent[];
};

function groupByCard(events: readonly TimeEvent[]): Map<string, CardEvents> {
  const by = new Map<string, CardEvents>();
  for (const e of events) {
    const card = cardOf(e);
    if (card === null) continue;
    const slot = (): CardEvents => {
      let g = by.get(card);
      if (g === undefined) {
        g = { landed: [], finished: [], verdicts: [], waits: [] };
        by.set(card, g);
      }
      return g;
    };
    if (e.kind === "card.landed") slot().landed.push(e);
    else if (e.kind === "card.finished") slot().finished.push(e);
    else if (e.kind === "pmv.verdict") slot().verdicts.push(e);
    else if (e.kind === "pmv.wait" || e.kind === "pmv.waived") slot().waits.push(e);
  }
  return by;
}

const last = <T>(xs: readonly T[]): T | undefined => xs[xs.length - 1];

type Marks = { readonly resumes: number[]; readonly exits: number[] };

/** What `slotHeld` reads, built once: Engineer rows by card, and resume and exit times by session. */
type Liveness = {
  readonly engineers: ReadonlyMap<string, readonly StuckSession[]>;
  readonly marks: ReadonlyMap<string, Marks>;
};

function livenessOf(input: StuckInput): Liveness {
  const engineers = new Map<string, StuckSession[]>();
  for (const s of input.sessions) {
    if (s.role !== "engineer" || s.card_id === null) continue;
    engineers.set(s.card_id, [...(engineers.get(s.card_id) ?? []), s]);
  }
  const marks = new Map<string, Marks>();
  for (const e of input.events) {
    const id = sessionOf(e);
    if (id === null || (e.kind !== "session.resume" && e.kind !== "session.exit")) continue;
    const m = marks.get(id) ?? { resumes: [], exits: [] };
    (e.kind === "session.resume" ? m.resumes : m.exits).push(e.at);
    marks.set(id, m);
  }
  return { engineers, marks };
}

/** True when an Engineer session of `card` is live at `end`: its newest start or resume has no exit after it. */
function slotHeld(live: Liveness, card: string, end: number): boolean {
  for (const s of live.engineers.get(card) ?? []) {
    if (s.started_at > end) continue;
    const m = live.marks.get(s.session_id);
    const from = Math.max(s.started_at, ...(m?.resumes.filter((t) => t <= end) ?? []));
    if (!(m?.exits ?? []).some((t) => t <= end && t >= from)) return true;
  }
  return false;
}

function shapeOf(
  input: StuckInput,
  live: Liveness,
  card: string,
  g: CardEvents,
  end: number,
): Shape | null {
  const upto = (e: TimeEvent) => e.at <= end;
  const landed = last(g.landed.filter(upto));
  if (landed === undefined) return null;
  if (g.finished.some((e) => upto(e) && e.id > landed.id)) return null;
  const old = (at: number) => end - at >= input.thresholdMs;
  if (old(landed.at) && slotHeld(live, card, end)) return "slot-held-merged";
  const verdict = last(g.verdicts.filter((e) => upto(e) && e.id > landed.id));
  const waits = g.waits.filter((e) => upto(e) && e.id > landed.id);
  if (verdict === undefined)
    return waits.length === 0 && old(landed.at) ? "landed-unchecked" : null;
  if (!old(verdict.at)) return null;
  if (verdict.data.verdict === "PASS") return "passed-unfinished";
  // A FAIL writes its waits in the same step, after the verdict: a wait with a higher id is its hold.
  return waits.some((w) => w.id > verdict.id) ? null : "fail-idle";
}

function stuckOfDay(
  input: StuckInput,
  live: Liveness,
  byCard: ReadonlyMap<string, CardEvents>,
  end: number,
  isToday: boolean,
): Record<Shape, string[]> {
  const cards: Record<Shape, string[]> = {
    "slot-held-merged": [],
    "fail-idle": [],
    "passed-unfinished": [],
    "landed-unchecked": [],
  };
  for (const [card, g] of byCard) {
    const shape = shapeOf(input, live, card, g, end);
    if (shape === null) continue;
    const connection = last(g.landed.filter((e) => e.at <= end))?.data.connection;
    if (isToday && input.closedNow.has(`${String(connection)}:${card}`)) continue;
    cards[shape].push(card);
  }
  return cards;
}

function pingsOfDay(messages: readonly StuckMessage[], start: number) {
  const mine = messages.filter(
    (m) =>
      m.to_addr === "owner" &&
      m.reply_to === null &&
      m.created_at >= start &&
      m.created_at < start + DAY_MS,
  );
  const tells: Record<string, number> = {};
  for (const c of TELL_CAUSES) tells[c] = 0;
  for (const m of mine)
    if (m.type === "message") {
      const c = tellCause(m);
      tells[c] = (tells[c] ?? 0) + 1;
    }
  const asks = mine.filter((m) => m.type === "ask");
  return {
    asks: asks.length,
    escalated: asks.filter((m) => m.escalated_from != null).length,
    tells,
  };
}

export function buildStuckReport(input: StuckInput): StuckReport {
  const sorted = { ...input, events: [...input.events].sort((a, b) => a.id - b.id) };
  const byCard = groupByCard(sorted.events);
  const live = livenessOf(sorted);
  const startOfToday = Math.floor(input.now / DAY_MS) * DAY_MS;
  const days: DayReport[] = [];
  for (let i = input.days - 1; i >= 0; i--) {
    const start = startOfToday - i * DAY_MS;
    const end = Math.min(start + DAY_MS - 1, input.now);
    const cards = stuckOfDay(sorted, live, byCard, end, start === startOfToday);
    const by_shape: Record<Shape, number> = {
      "slot-held-merged": cards["slot-held-merged"].length,
      "fail-idle": cards["fail-idle"].length,
      "passed-unfinished": cards["passed-unfinished"].length,
      "landed-unchecked": cards["landed-unchecked"].length,
    };
    days.push({
      day: new Date(start).toISOString().slice(0, 10),
      stuck: { total: SHAPES.reduce((n, s) => n + by_shape[s], 0), by_shape },
      cards,
      ...pingsOfDay(input.messages, start),
    });
  }
  return { days, notes: NOTES };
}

/** One line per day, then the notes. */
export function renderStuck(r: StuckReport): string {
  const lines = r.days.map((d) => {
    const shapes = SHAPES.map((s) => `${s} ${d.stuck.by_shape[s]}`).join(", ");
    const tells = Object.entries(d.tells)
      .filter(([, n]) => n > 0)
      .map(([c, n]) => `${c} ${n}`)
      .join(", ");
    return `${d.day}: stuck ${d.stuck.total} (${shapes}); asks ${d.asks} (escalated ${d.escalated}); tells ${tells || "0"}`;
  });
  return `${[...lines, ...r.notes.map((n) => `note: ${n}`)].join("\n")}\n`;
}
