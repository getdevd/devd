/**
 * The fleet view of `devd metrics fleet`: verified issues, preventable empty slot-minutes, stage
 * waits, and tokens and priced cost, per UTC day with a rolling seven-day trend. Pure: it reads
 * rows, events and a pricer, makes no model call and reads no clock, so one input gives one
 * report.
 */
import { type Pricer, turnCostUsd } from "./cost.ts";
import { median } from "./report.ts";
import { buildTimeReport } from "./time.ts";
import type { TurnUsage } from "./usage-source.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const HOUR = 60 * MINUTE;

export interface FleetEvent {
  readonly at: number;
  readonly kind: string;
  readonly data: Readonly<Record<string, unknown>>;
}

export interface FleetSession {
  readonly session_id: string;
  readonly role: string;
  readonly card_id: string | null;
  readonly project: string | null;
  readonly machine: string;
  readonly runtime: string;
  readonly status: string;
  readonly started_at: number;
}

export interface FleetTurn extends TurnUsage {
  readonly session_id: string;
}

/** A recorded capacity: from `from` until the next record, `slots` physical slots. */
export interface CapacityRecord {
  /** The machine the slots belong to; absent for a fleet-wide figure, which has no compatibility evidence. */
  readonly machine?: string;
  readonly at: number;
  readonly slots: number;
}

export interface FleetInput {
  /** UTC epoch ms; the start is inclusive and the end is exclusive. */
  readonly window: { readonly start: number; readonly end: number };
  readonly events: readonly FleetEvent[];
  readonly sessions: readonly FleetSession[];
  readonly cardClasses: ReadonlyMap<string, string | null>;
  /** The repository of each card, and the repositories each machine holds: the compatibility evidence. */
  readonly cardRepos?: ReadonlyMap<string, string>;
  readonly machineRepos?: ReadonlyMap<string, ReadonlySet<string>>;
  readonly turns: readonly FleetTurn[];
  readonly pricer: Pricer;
  /** Capacity records; with none, `fallbackSlots` (an operator statement) or unknown applies. */
  readonly capacity: readonly CapacityRecord[];
  readonly fallbackSlots?: number;
  readonly version: string;
}

/** The kinds of event the report reads, so a caller can read only these. */
export const FLEET_EVENT_KINDS: readonly string[] = [
  "card.moved",
  "card.landed",
  "card.done",
  "card.blocked",
  "card.unblocked",
  "card.parked",
  "card.unparked",
  "pmv.verdict",
  "spec.review",
  "review.verdict",
  "session.active",
  "session.idle",
  "session.exit",
  "session.resume",
  "session.owner-prompt",
  "capacity.set",
];

/**
 * A report reads the fleet events of the newest `FLEET_READ_DAYS` days only, so its input, and
 * the time it takes, do not grow with the history. A card or session older than that has
 * left the window of every measure.
 */
export const FLEET_READ_DAYS = 30;

const READY_STATES = new Set(["ready", "todo"]);
const STARTED_STATES = new Set(["in_progress", "in progress"]);

const num = (x: number): number => Math.round(x * 100) / 100;
const byTime = (a: FleetEvent, b: FleetEvent) => a.at - b.at;
const cardOf = (e: FleetEvent) => (typeof e.data.card === "string" ? e.data.card : null);
const sessionOf = (e: FleetEvent) => (typeof e.data.session === "string" ? e.data.session : null);

/** The nearest-rank percentile; null for no values. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? null;
}

type Span = readonly [number, number];

/** The intervals in which a session is alive: start (or resume) to exit; open ones end at `end`. */
function aliveSpans(s: FleetSession, events: readonly FleetEvent[], end: number): Span[] {
  const spans: Span[] = [];
  let from: number | null = s.started_at;
  let last = s.started_at;
  for (const e of events) {
    last = Math.max(last, e.at);
    if (e.kind === "session.exit" && from !== null) {
      spans.push([from, Math.max(from, e.at)]);
      from = null;
    } else if (e.kind === "session.resume" && from === null) from = e.at;
  }
  if (from !== null) spans.push([from, s.status === "gone" ? Math.max(from, last) : end]);
  return spans;
}

/** One session's idle spans: `session.idle` to the next active mark or exit; open ones end at `end`. */
function idleSpans(events: readonly FleetEvent[], end: number): Span[] {
  const spans: Span[] = [];
  let from: number | null = null;
  for (const e of events) {
    if (e.kind === "session.idle" && from === null) from = e.at;
    else if (from !== null && (e.kind === "session.active" || e.kind === "session.exit")) {
      spans.push([from, e.at]);
      from = null;
    }
  }
  if (from !== null) spans.push([from, end]);
  return spans;
}

/** The parts of `spans` that no span of `cut` covers. */
function subtract(spans: readonly Span[], cut: readonly Span[]): Span[] {
  // Merge the cuts into disjoint, sorted ranges, so each span meets only the cuts it overlaps.
  const merged: [number, number][] = [];
  for (const [c, d] of [...cut].sort((x, y) => x[0] - y[0])) {
    const last = merged.at(-1);
    if (last !== undefined && c <= last[1]) last[1] = Math.max(last[1], d);
    else merged.push([c, d]);
  }
  return spans.flatMap(([a, b]): Span[] => {
    // The first merged cut that ends after `a`.
    let lo = 0;
    let hi = merged.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((merged[mid]?.[1] ?? 0) > a) hi = mid;
      else lo = mid + 1;
    }
    const out: Span[] = [];
    let from = a;
    for (let i = lo; i < merged.length; i++) {
      const [c, d] = merged[i] ?? [0, 0];
      if (c >= b) break;
      if (c > from) out.push([from, c]);
      from = Math.max(from, d);
    }
    if (from < b) out.push([from, b]);
    return out;
  });
}

const overlap = (a: number, b: number, from: number, to: number) =>
  Math.max(0, Math.min(b, to) - Math.max(a, from));

interface CardFacts {
  readonly card: string;
  eligible: number | null;
  /** The intervals in which the card sits in a runnable state; an open one ends at infinity. */
  runnable: Span[];
  runnableSince: number | null;
  /** The time of the first passed spec review: the evidence that the card is authorized. */
  authorized: number | null;
  started: number | null;
  firstReviewPass: number | null;
  verified: number | null;
  landed: number | null;
  done: number | null;
}

/** First eligibility, start, review pass, landing, done and verification of every card. */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: one pass over the event kinds that mark a card's stages.
function cardFacts(events: readonly FleetEvent[]): Map<string, CardFacts> {
  const facts = new Map<string, CardFacts>();
  const of = (card: string): CardFacts => {
    const f = facts.get(card) ?? {
      card,
      eligible: null,
      runnable: [],
      runnableSince: null,
      authorized: null,
      started: null,
      firstReviewPass: null,
      verified: null,
      landed: null,
      done: null,
    };
    facts.set(card, f);
    return f;
  };
  for (const e of events) {
    const card = cardOf(e);
    if (card === null) continue;
    const f = of(card);
    const state = String(e.data.state ?? "").toLowerCase();
    if (e.kind === "card.moved") moveCard(f, state, e.at);
    else if (e.kind === "spec.review" && e.data.verdict === "PASS") f.authorized ??= e.at;
    else if (e.kind === "review.verdict" && e.data.verdict === "PASS") f.firstReviewPass ??= e.at;
    else if (e.kind === "pmv.verdict" && e.data.verdict === "PASS") {
      f.verified ??= e.at;
      closeRunnable(f, e.at);
    } else if (e.kind === "card.landed") f.landed ??= e.at;
    else if (e.kind === "card.done") f.done ??= e.at;
  }
  for (const f of facts.values()) closeRunnable(f, Number.POSITIVE_INFINITY);
  return facts;
}

function closeRunnable(f: CardFacts, at: number): void {
  if (f.runnableSince !== null) f.runnable.push([f.runnableSince, at]);
  f.runnableSince = null;
}

/** A move into a ready state opens a runnable interval; a move to any other state ends it. */
function moveCard(f: CardFacts, state: string, at: number): void {
  if (READY_STATES.has(state)) {
    f.eligible ??= at;
    f.runnableSince ??= at;
    return;
  }
  closeRunnable(f, at);
  if (STARTED_STATES.has(state)) f.started ??= at;
}

/** The intervals a card is held, blocked or waiting, from the open and close events. */
function openSpans(
  events: readonly FleetEvent[],
  open: string,
  close: string,
  end: number,
): Map<string, Span[]> {
  const out = new Map<string, Span[]>();
  const began = new Map<string, number>();
  for (const e of events) {
    const card = cardOf(e);
    if (card === null) continue;
    if (e.kind === open && !began.has(card)) began.set(card, e.at);
    else if (e.kind === close && began.has(card)) {
      out.set(card, [...(out.get(card) ?? []), [began.get(card) ?? e.at, e.at]]);
      began.delete(card);
    }
  }
  for (const [card, from] of began) out.set(card, [...(out.get(card) ?? []), [from, end]]);
  return out;
}

const within = (spans: readonly Span[] | undefined, t: number) =>
  (spans ?? []).some(([a, b]) => a <= t && t < b);

interface Capacity {
  /** The slots of each machine at t; the key "" holds fleet-wide records. */
  byMachine(t: number): ReadonlyMap<string, number>;
  /** The slots at time t; null when no capacity is known. */
  at(t: number): number | null;
  readonly source: "recorded" | "operator" | "unknown";
}

function capacityOf(input: FleetInput): Capacity {
  const records = [...input.capacity].sort((a, b) => a.at - b.at);
  const byMachine = (t: number): ReadonlyMap<string, number> => {
    const latest = new Map<string, number>();
    // A fleet-wide record and per-machine records are two forms of one capacity: the newer
    // form replaces the older one, so the same slots are never counted twice.
    for (const r of records) {
      if (r.at > t) continue;
      if (r.machine === undefined) latest.clear();
      else latest.delete("");
      latest.set(r.machine ?? "", r.slots);
    }
    return latest;
  };
  if (records.length > 0)
    return {
      source: "recorded",
      byMachine,
      at: (t) => {
        const m = byMachine(t);
        return m.size === 0 ? null : [...m.values()].reduce((n, v) => n + v, 0);
      },
    };
  if (input.fallbackSlots !== undefined) {
    const slots = input.fallbackSlots;
    return { source: "operator", byMachine: () => new Map([["", slots]]), at: () => slots };
  }
  return { source: "unknown", byMachine: () => new Map(), at: () => null };
}

/**
 * How many of the cards a distinct free slot of a machine that holds their repository can take.
 * A fleet-wide capacity, or a card or machine with no repository record, gives no evidence of
 * compatibility: it matches nothing.
 */
function matchCards(
  input: FleetInput,
  cards: readonly string[],
  slots: ReadonlyMap<string, number>,
  aliveOn: ReadonlyMap<string, readonly Span[]>,
  at: number,
): number {
  const units: string[] = [];
  for (const [machine, n] of slots) {
    const busy = (aliveOn.get(machine) ?? []).filter(([a, b]) => a <= at && at < b).length;
    for (let i = 0; i < n - busy; i++) units.push(machine);
  }
  const fits = (card: string, machine: string) => {
    const repo = input.cardRepos?.get(card);
    return repo !== undefined && input.machineRepos?.get(machine)?.has(repo) === true;
  };
  const owner = new Map<number, string>();
  const place = (card: string, seen: Set<number>): boolean => {
    for (const [u, machine] of units.entries()) {
      if (seen.has(u) || !fits(card, machine)) continue;
      seen.add(u);
      const holder = owner.get(u);
      if (holder === undefined || place(holder, seen)) {
        owner.set(u, card);
        return true;
      }
    }
    return false;
  };
  return cards.filter((card) => place(card, new Set())).length;
}

interface Segment {
  from: number;
  to: number;
  slots: number | null;
  alive: number;
  runnable: number;
  /** Runnable issues that a distinct compatible free slot can take. */
  matched: number;
  held: number;
  dependency: number;
  idleOccupied: number;
}

/** The window cut at every change of capacity, occupancy, eligibility, hold or idle state. */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: one sweep that gathers every state change of the window.
function segments(
  input: FleetInput,
  facts: ReadonlyMap<string, CardFacts>,
  alive: readonly Span[],
  idle: readonly Span[],
  held: ReadonlyMap<string, Span[]>,
  blocked: ReadonlyMap<string, Span[]>,
  cap: Capacity,
  aliveOn: ReadonlyMap<string, readonly Span[]>,
): Segment[] {
  const { start, end } = input.window;
  const marks = new Set<number>([start, end]);
  const add = (t: number) => {
    if (t > start && t < end) marks.add(t);
  };
  for (let d = Math.ceil(start / DAY) * DAY; d < end; d += DAY) add(d);
  for (const r of input.capacity) add(r.at);
  for (const span of [...alive, ...idle]) for (const t of span) add(t);
  for (const f of facts.values()) {
    for (const t of [f.authorized, f.started, f.verified]) if (t !== null) add(t);
    for (const span of f.runnable) for (const t of span) add(t);
  }
  for (const map of [held, blocked])
    for (const spans of map.values()) for (const span of spans) for (const t of span) add(t);
  const points = [...marks].sort((a, b) => a - b);
  const out: Segment[] = [];
  for (let i = 0; i + 1 < points.length; i++) {
    const from = points[i] ?? start;
    const to = points[i + 1] ?? end;
    const cards: string[] = [];
    let heldN = 0;
    let dep = 0;
    for (const f of facts.values()) {
      if (!within(f.runnable, from)) continue;
      // Without a passed spec review the issue is not known to be authorized: it adds to
      // no preventable minute and the empty minute stays unknown.
      if (f.authorized === null || f.authorized > from) continue;
      if (within(held.get(f.card), from)) heldN++;
      else if (within(blocked.get(f.card), from)) dep++;
      else cards.push(f.card);
    }
    out.push({
      from,
      to,
      slots: cap.at(from),
      alive: alive.filter(([a, b]) => a <= from && from < b).length,
      runnable: cards.length,
      matched: matchCards(input, cards, cap.byMachine(from), aliveOn, from),
      held: heldN,
      dependency: dep,
      idleOccupied: idle.filter(([a, b]) => a <= from && from < b).length,
    });
  }
  return out;
}

interface SlotFigures {
  configured_slot_hours: number;
  /** Intervals of the window with no recorded capacity, as hours. */
  unknown_capacity_hours: number;
  occupied_slot_hours: number;
  zero_session_minutes: number;
  peak_occupancy: number;
  preventable_slot_minutes: number;
  occupied_idle_slot_minutes: number;
  empty_slot_minutes: {
    owner_hold: number;
    dependency_wait: number;
    missing_capacity: number;
    unknown: number;
  };
}

function slotFigures(segs: readonly Segment[]): SlotFigures {
  let configured = 0;
  let unknownCap = 0;
  let occupied = 0;
  let zero = 0;
  let peak = 0;
  let preventable = 0;
  let idleOcc = 0;
  const empty = { owner_hold: 0, dependency_wait: 0, missing_capacity: 0, unknown: 0 };
  for (const s of segs) {
    const ms = s.to - s.from;
    occupied += s.alive * ms;
    idleOcc += s.idleOccupied * ms;
    if (s.alive === 0) zero += ms;
    peak = Math.max(peak, s.alive);
    if (s.slots === null) {
      unknownCap += ms;
      continue;
    }
    configured += s.slots * ms;
    const free = Math.max(0, s.slots - s.alive);
    const prevent = Math.min(free, s.matched);
    preventable += prevent * ms;
    let left = free - prevent;
    const hold = Math.min(left, s.held);
    left -= hold;
    const dep = Math.min(left, s.dependency);
    left -= dep;
    empty.owner_hold += hold * ms;
    empty.dependency_wait += dep * ms;
    // Runnable issues that no slot could take: capacity, not idleness, is missing.
    empty.missing_capacity += Math.max(0, s.runnable - free) * ms;
    empty.unknown += left * ms;
  }
  const mins = (ms: number) => num(ms / MINUTE);
  return {
    configured_slot_hours: num(configured / HOUR),
    unknown_capacity_hours: num(unknownCap / HOUR),
    occupied_slot_hours: num(occupied / HOUR),
    zero_session_minutes: Math.round(zero / MINUTE),
    peak_occupancy: peak,
    preventable_slot_minutes: Math.round(preventable / MINUTE),
    occupied_idle_slot_minutes: Math.round(idleOcc / MINUTE),
    empty_slot_minutes: {
      owner_hold: mins(empty.owner_hold),
      dependency_wait: mins(empty.dependency_wait),
      missing_capacity: mins(empty.missing_capacity),
      unknown: mins(empty.unknown),
    },
  };
}

interface Dims {
  project: string;
  worker: string;
  role: string;
  issue_class: string;
}

type Dimension = "project" | "worker" | "role" | "issue_class";
const DIMENSIONS: readonly Dimension[] = ["project", "worker", "role", "issue_class"];
type ByDimension = Record<Dimension, UsageRow[]>;

interface UsageRow {
  key: string;
  input_tokens: number;
  output_tokens: number;
  cache_tokens: number;
  usd: number;
  unpriced_tokens: number;
  verified_issues: number;
  cost_per_verified_issue: number | null;
  owner_interventions: number;
  owner_interventions_per_verified_issue: number | null;
}

class Acc {
  input = 0;
  output = 0;
  cache = 0;
  usd = 0;
  unpriced = 0;
  interventions = 0;
  readonly verified = new Set<string>();
}

function byDimension(rows: (d: Dimension) => UsageRow[]): ByDimension {
  return {
    project: rows("project"),
    worker: rows("worker"),
    role: rows("role"),
    issue_class: rows("issue_class"),
  };
}

/** Daily usage per dimension; `coverage` lists the roles and providers with no price. */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: one pass that attributes turns, prompts and verified issues to the four dimensions.
function usageFigures(
  input: FleetInput,
  dimsOf: (sessionId: string) => Dims,
  verifiedBy: ReadonlyMap<string, Set<string>>,
  interventions: readonly FleetEvent[],
  start: number,
  end: number,
) {
  const tables = new Map<Dimension, Map<string, Acc>>(DIMENSIONS.map((d) => [d, new Map()]));
  const unpriced = new Map<
    string,
    { role: string; provider: string; tokens: number; models: Set<string> }
  >();
  const touch = (d: Dimension, key: string) => {
    const m = tables.get(d) ?? new Map<string, Acc>();
    const a = m.get(key) ?? new Acc();
    m.set(key, a);
    return a;
  };
  let tokens = 0;
  for (const t of input.turns) {
    if (t.at === null || t.at < start || t.at >= end || t.model === "<synthetic>") continue;
    const dims = dimsOf(t.session_id);
    const usd = turnCostUsd(t, input.pricer);
    const all = t.input + t.cache_read + t.cache_write + t.output;
    tokens += all;
    if (usd === null) {
      const provider = input.pricer.provider(t);
      const key = `${dims.role}\n${provider}`;
      const row = unpriced.get(key) ?? {
        role: dims.role,
        provider,
        tokens: 0,
        models: new Set<string>(),
      };
      row.tokens += all;
      row.models.add(t.model ?? "unknown");
      unpriced.set(key, row);
    }
    for (const d of DIMENSIONS) {
      const a = touch(d, dims[d]);
      a.input += t.input;
      a.output += t.output;
      a.cache += t.cache_read + t.cache_write;
      if (usd === null) a.unpriced += all;
      else a.usd += usd;
    }
  }
  for (const e of interventions) {
    const id = sessionOf(e);
    if (e.at < start || e.at >= end || id === null) continue;
    const dims = dimsOf(id);
    for (const d of DIMENSIONS) touch(d, dims[d]).interventions++;
  }
  for (const [card, sets] of verifiedBy) {
    for (const dims of sets) {
      const parts = dims.split("\n");
      for (const [i, d] of DIMENSIONS.entries()) touch(d, parts[i] ?? "unknown").verified.add(card);
    }
  }
  const rows = (d: Dimension): UsageRow[] =>
    [...(tables.get(d) ?? new Map<string, Acc>())]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([key, a]) => ({
        key,
        input_tokens: a.input,
        output_tokens: a.output,
        cache_tokens: a.cache,
        usd: num(a.usd),
        unpriced_tokens: a.unpriced,
        verified_issues: a.verified.size,
        cost_per_verified_issue: a.verified.size === 0 ? null : num(a.usd / a.verified.size),
        owner_interventions: a.interventions,
        owner_interventions_per_verified_issue:
          a.verified.size === 0 ? null : num(a.interventions / a.verified.size),
      }));
  let exactUsd = 0;
  for (const a of tables.get("project")?.values() ?? []) exactUsd += a.usd;
  return {
    tokens,
    exactUsd,
    by: byDimension(rows),
    unpriced: [...unpriced.values()]
      .map((r) => ({ ...r, models: [...r.models].sort() }))
      .sort((a, b) => a.role.localeCompare(b.role) || a.provider.localeCompare(b.provider)),
  };
}

export interface StageWaits {
  sample_size: number;
  total_s: { median: number | null; p90: number | null };
  waiting_to_start_s: { median: number | null; p90: number | null };
  working_s: { median: number | null; p90: number | null };
  waiting_after_review_s: { median: number | null; p90: number | null };
  unfinished_eligible: { count: number; median_age_s: number | null; max_age_s: number | null };
}

function spread(values: readonly number[]) {
  return { median: median(values), p90: percentile(values, 90) };
}

/** The roles and providers of sessions alive in [from, to) with no counted turn in it. */
function sessionsWithoutUsage(
  input: FleetInput,
  aliveBy: ReadonlyMap<string, Span[]>,
  from: number,
  to: number,
): { role: string; provider: string }[] {
  const used = new Set(
    input.turns
      .filter((t) => t.at !== null && t.at >= from && t.at < to && t.model !== "<synthetic>")
      .map((t) => t.session_id),
  );
  const missing = new Map<string, { role: string; provider: string }>();
  for (const s of input.sessions) {
    const live = (aliveBy.get(s.session_id) ?? []).some(([a, b]) => overlap(a, b, from, to) > 0);
    if (!live || used.has(s.session_id)) continue;
    const provider = input.pricer.provider({
      runtime: s.runtime,
      model: null,
      at: null,
      input: 0,
      cache_read: 0,
      cache_write: 0,
      output: 0,
    });
    missing.set(`${s.role}\n${provider}`, { role: s.role, provider });
  }
  return [...missing.values()].sort(
    (a, b) => a.role.localeCompare(b.role) || a.provider.localeCompare(b.provider),
  );
}

/**
 * Working, idle, blocked and down session time in minutes, from the same walk that
 * `devd metrics time` uses, so the two reports agree over the same window.
 */
function sessionTime(input: FleetInput, events: readonly FleetEvent[], since: number, now: number) {
  const report = buildTimeReport(
    input.sessions.map((s) => ({
      session_id: s.session_id,
      role: s.role,
      machine: s.machine,
      started_at: s.started_at,
    })),
    events.map((e, id) => ({ id, at: e.at, kind: e.kind, data: e.data })),
    { since, now },
  );
  const sum = (f: (m: (typeof report.machines)[number]) => number) =>
    num(report.machines.reduce((n, m) => n + f(m), 0) / MINUTE);
  return {
    working_min: sum((m) => m.working),
    idle_min: sum((m) => m.idle),
    blocked_min: sum((m) => m.blocked),
    down_min: sum((m) => m.down),
    no_session_min: sum((m) => m.no_session),
  };
}

export function buildFleet(input: FleetInput) {
  const { start, end } = input.window;
  const events = [...input.events].sort(byTime);
  const sessionEvents = new Map<string, FleetEvent[]>();
  for (const e of events) {
    const id = sessionOf(e);
    if (id === null) continue;
    const own = sessionEvents.get(id);
    if (own === undefined) sessionEvents.set(id, [e]);
    else own.push(e);
  }
  const engineers = input.sessions.filter((s) => s.role === "engineer");
  const aliveBy = new Map(
    input.sessions.map((s) => [
      s.session_id,
      aliveSpans(s, sessionEvents.get(s.session_id) ?? [], end),
    ]),
  );
  const aliveOn = new Map<string, Span[]>();
  for (const s of engineers)
    aliveOn.set(s.machine, [
      ...(aliveOn.get(s.machine) ?? []),
      ...(aliveBy.get(s.session_id) ?? []),
    ]);
  const alive = engineers.flatMap((s) => aliveBy.get(s.session_id) ?? []);
  const idleBy = new Map(
    input.sessions.map((s) => [
      s.session_id,
      idleSpans(sessionEvents.get(s.session_id) ?? [], end),
    ]),
  );
  const idle = engineers.flatMap((s) => idleBy.get(s.session_id) ?? []);
  // Working time is alive time minus the recorded idle spans.
  const workBy = new Map(
    input.sessions.map((s) => [
      s.session_id,
      subtract(aliveBy.get(s.session_id) ?? [], idleBy.get(s.session_id) ?? []),
    ]),
  );

  const facts = cardFacts(events);
  const held = openSpans(events, "card.parked", "card.unparked", end);
  const blocked = openSpans(events, "card.blocked", "card.unblocked", end);
  const cap = capacityOf(input);
  const segs = segments(input, facts, alive, idle, held, blocked, cap, aliveOn);

  const bySession = new Map(input.sessions.map((s) => [s.session_id, s]));
  const dimsOf = (id: string): Dims => {
    const s = bySession.get(id);
    return {
      project: s?.project ?? "unknown",
      worker: s?.machine ?? "unknown",
      role: s?.role ?? "unknown",
      issue_class:
        s?.card_id == null ? "none" : (input.cardClasses.get(s.card_id) ?? "unclassified"),
    };
  };
  const dimsOfCard = (card: string): string[] => {
    const keys = new Set<string>();
    for (const s of input.sessions) {
      if (s.card_id !== card) continue;
      const d = dimsOf(s.session_id);
      keys.add(DIMENSIONS.map((k) => d[k]).join("\n"));
    }
    return [...keys];
  };
  const interventions = events.filter((e) => e.kind === "session.owner-prompt");

  const dayStarts: number[] = [];
  for (let d = Math.floor(start / DAY) * DAY; d < end; d += DAY) dayStarts.push(d);
  const days = dayStarts.map((d) => {
    const from = Math.max(d, start);
    const to = Math.min(d + DAY, end);
    const inDay = (t: number | null) => t !== null && t >= from && t < to;
    const dayFacts = [...facts.values()];
    const verified = dayFacts.filter((f) => inDay(f.verified));
    const verifiedBy = new Map(verified.map((f) => [f.card, new Set(dimsOfCard(f.card))]));
    const usage = usageFigures(input, dimsOf, verifiedBy, interventions, from, to);
    const noUsage = sessionsWithoutUsage(input, aliveBy, from, to);
    const slots = slotFigures(segs.filter((s) => s.from >= from && s.to <= to).map((s) => s));
    return {
      day: new Date(d).toISOString().slice(0, 10),
      from,
      to,
      verified_issues: verified.length,
      landed_only_issues: dayFacts.filter((f) => inDay(f.landed) && !inDay(f.verified)).length,
      landed_issues: dayFacts.filter((f) => inDay(f.landed)).length,
      done_only_issues: dayFacts.filter((f) => inDay(f.done) && !inDay(f.verified)).length,
      done_issues: dayFacts.filter((f) => inDay(f.done)).length,
      slots,
      session_time: sessionTime(input, events, from, to),
      tokens: usage.tokens,
      /** The day's priced cost before rounding; the comparison tests limits on it. */
      usd_exact: usage.exactUsd,
      usage: usage.by,
      price_coverage: {
        inconclusive: usage.unpriced.length > 0 || noUsage.length > 0,
        no_price: usage.unpriced,
        no_usage: noUsage,
      },
    };
  });

  const trend7 = days.map((day, i) => {
    const w = days.slice(Math.max(0, i + 1 - 7), i + 1);
    const sum = (f: (x: (typeof days)[number]) => number) => w.reduce((n, x) => n + f(x), 0);
    return {
      day: day.day,
      days_in_trend: w.length,
      verified_issues: sum((x) => x.verified_issues),
      verified_issues_per_day: num(sum((x) => x.verified_issues) / w.length),
      preventable_slot_minutes: sum((x) => x.slots.preventable_slot_minutes),
      tokens: sum((x) => x.tokens),
      usd: num(sum((x) => x.usage.project.reduce((n, r) => n + r.usd, 0))),
    };
  });

  const total = slotFigures(segs);
  return {
    window: {
      start,
      end,
      start_iso: new Date(start).toISOString(),
      end_iso: new Date(end).toISOString(),
    },
    version: input.version,
    zero_model_calls: true,
    capacity: {
      source: cap.source,
      annotations: [...input.capacity]
        .sort((a, b) => a.at - b.at)
        .map((r) => ({ at: new Date(r.at).toISOString(), slots: r.slots })),
    },
    event_boundaries: {
      first_event: events[0] === undefined ? null : new Date(events[0].at).toISOString(),
      last_event:
        events.at(-1) === undefined ? null : new Date(events.at(-1)?.at ?? 0).toISOString(),
      events: events.length,
      sessions: input.sessions.length,
    },
    totals: {
      ...total,
      session_time: sessionTime(input, events, start, end),
      distinct_verified_issues: [...facts.values()].filter(
        (f) => f.verified !== null && f.verified >= start && f.verified < end,
      ).length,
      distinct_done_issues: [...facts.values()].filter(
        (f) => f.done !== null && f.done >= start && f.done < end,
      ).length,
      distinct_landed_issues: [...facts.values()].filter(
        (f) => f.landed !== null && f.landed >= start && f.landed < end,
      ).length,
    },
    days,
    trend7,
    stage_waits: stageWaits(facts, workBy, input, end),
  };
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: one pass that measures each stage of a finished issue.
function stageWaits(
  facts: ReadonlyMap<string, CardFacts>,
  workBy: ReadonlyMap<string, Span[]>,
  input: FleetInput,
  end: number,
): StageWaits {
  const { start } = input.window;
  const seconds = (ms: number) => Math.round(ms / 1000);
  const total: number[] = [];
  const toStart: number[] = [];
  const working: number[] = [];
  const afterReview: number[] = [];
  const ages: number[] = [];
  for (const f of facts.values()) {
    if (f.eligible === null || f.eligible >= end) continue;
    if (f.verified === null || f.verified >= end) {
      ages.push(end - f.eligible);
      continue;
    }
    if (f.verified < start) continue;
    const sessions = input.sessions.filter((s) => s.card_id === f.card && s.role === "engineer");
    const firstSession = Math.min(
      f.started ?? Number.POSITIVE_INFINITY,
      ...sessions.map((s) => s.started_at),
    );
    const began = Number.isFinite(firstSession) ? firstSession : f.eligible;
    const reviewed = f.firstReviewPass ?? f.verified;
    let work = 0;
    for (const s of sessions)
      for (const [a, b] of workBy.get(s.session_id) ?? []) work += overlap(a, b, began, reviewed);
    total.push(seconds(f.verified - f.eligible));
    toStart.push(seconds(Math.max(0, began - f.eligible)));
    working.push(seconds(work));
    if (f.firstReviewPass !== null)
      afterReview.push(seconds(Math.max(0, f.verified - f.firstReviewPass)));
  }
  return {
    sample_size: total.length,
    total_s: spread(total),
    waiting_to_start_s: spread(toStart),
    working_s: spread(working),
    waiting_after_review_s: spread(afterReview),
    unfinished_eligible: {
      count: ages.length,
      median_age_s: median(ages.map(seconds)),
      max_age_s: ages.length === 0 ? null : seconds(Math.max(...ages)),
    },
  };
}

export type FleetReport = ReturnType<typeof buildFleet>;

/** The figures of one window of a comparison. */
export interface WindowFigures {
  window: { start_iso: string; end_iso: string };
  /** Verified issues in the window; also the sample of the throughput figure. */
  verified_issues: number;
  verified_issues_per_day: number;
  /** Issues with a time to verified completion; the sample of the median and the 90th percentile. */
  completion_sample_size: number;
  median_completion_s: number | null;
  p90_completion_s: number | null;
  /** Issues eligible and not verified at the window end, aged at that instant. */
  unfinished_issues: number;
  median_unfinished_age_s: number | null;
  preventable_slot_minutes: number;
  average_daily_usd: number;
  /** The same figure before rounding: the verdict tests it, the display rounds it. */
  average_daily_usd_exact: number;
  /** Days of the window, the divisor of the two daily figures. */
  window_days: number;
  /** Why the window cannot support a verdict; empty when it can. */
  inconclusive_reasons: string[];
}

export const MIN_VERIFIED_FOR_COMPARISON = 5;

function windowFigures(r: FleetReport): WindowFigures {
  const days = (r.window.end - r.window.start) / DAY;
  const w = r.stage_waits;
  const usd = r.days.reduce((n, d) => n + d.usd_exact, 0);
  const reasons: string[] = [];
  const verified = r.totals.distinct_verified_issues;
  if (verified < MIN_VERIFIED_FOR_COMPARISON)
    reasons.push(`fewer than ${MIN_VERIFIED_FOR_COMPARISON} verified issues`);
  if (w.total_s.median === null || w.total_s.p90 === null)
    reasons.push("no time to verified completion");
  if (r.days.some((d) => d.price_coverage.inconclusive)) reasons.push("incomplete pricing");
  if (r.totals.unknown_capacity_hours > 0) reasons.push("unknown capacity");
  return {
    window: { start_iso: r.window.start_iso, end_iso: r.window.end_iso },
    verified_issues: verified,
    verified_issues_per_day: num(verified / days),
    completion_sample_size: w.sample_size,
    median_completion_s: w.total_s.median,
    p90_completion_s: w.total_s.p90,
    unfinished_issues: w.unfinished_eligible.count,
    median_unfinished_age_s: w.unfinished_eligible.median_age_s,
    preventable_slot_minutes: r.totals.preventable_slot_minutes,
    average_daily_usd: num(usd / days),
    average_daily_usd_exact: usd / days,
    window_days: num(days),
    inconclusive_reasons: reasons,
  };
}

export type ComparisonVerdict = "improved" | "not improved" | "inconclusive";

/**
 * Two reports of two windows side by side. A verdict of `improved` needs more verified issues per
 * day, a lower median, a 90th percentile that does not rise, less preventable idle time and daily
 * spend that is no higher than before and within the authorized daily limit. A window with sparse
 * or incomplete data gives `inconclusive`, never `improved`.
 */
export function compareFleet(before: FleetReport, after: FleetReport, dayLimitUsd?: number) {
  const b = windowFigures(before);
  const a = windowFigures(after);
  let verdict: ComparisonVerdict = "inconclusive";
  if (b.inconclusive_reasons.length === 0 && a.inconclusive_reasons.length === 0) {
    const better =
      a.verified_issues_per_day > b.verified_issues_per_day &&
      (a.median_completion_s ?? Number.POSITIVE_INFINITY) <
        (b.median_completion_s ?? Number.NEGATIVE_INFINITY) &&
      (a.p90_completion_s ?? Number.POSITIVE_INFINITY) <=
        (b.p90_completion_s ?? Number.NEGATIVE_INFINITY) &&
      a.preventable_slot_minutes < b.preventable_slot_minutes &&
      a.average_daily_usd_exact <= b.average_daily_usd_exact &&
      (dayLimitUsd === undefined || a.average_daily_usd_exact <= dayLimitUsd);
    verdict = better ? "improved" : "not improved";
  }
  return {
    version: after.version,
    zero_model_calls: true,
    verdict,
    daily_limit_usd: dayLimitUsd ?? null,
    before: b,
    after: a,
  };
}

export type FleetComparison = ReturnType<typeof compareFleet>;
