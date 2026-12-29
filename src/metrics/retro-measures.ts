/**
 * The measures of the retro: four groups (autonomy, throughput, efficiency, tokens) over a
 * rolling window that ends at `end`, as one 7-day value and one value per day of the window.
 * `computeMeasures` is pure: rows and events in, numbers out, no clock and no model call.
 * A value is null ("no data") when the window holds nothing to measure, never 0.
 */
import type { Config } from "../core/config.ts";
import type { Store } from "../core/store.ts";
import {
  buildFleet,
  FLEET_EVENT_KINDS,
  FLEET_READ_DAYS,
  type FleetEvent,
  type FleetSession,
  percentile,
} from "./fleet.ts";
import { type GapMeasures, gapMeasures } from "./gap-measures.ts";
import { attribute, isCoordinationRole, turnSegments, type UsageSegment } from "./usage.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** A stop that nothing restarted within this long counts as a stop with no restart. */
const RESTART_MS = 60 * MINUTE;
/** A card Done this long with no PASS counts as Done with no PASS. */
const NO_PASS_MS = 24 * HOUR;
const TOP_SESSIONS = 5;

/** A session row, with the fields the measures read. */
type MeasureSession = FleetSession & {
  readonly verifier: boolean;
  /** The token totals of the row; null when none are stored. */
  readonly tokens: {
    readonly input: number;
    readonly cache_read: number;
    readonly cache_write: number;
    readonly output: number;
  } | null;
};

/** One counted model turn of a session. */
type MeasureTurn = {
  readonly session_id: string;
  readonly at: number;
  readonly input: number;
  readonly cache_read: number;
  readonly cache_write: number;
  readonly output: number;
};

/** Everything `computeMeasures` reads. It is plain data, so a fixture can hold it as JSON. */
export type MeasureInput = {
  readonly events: readonly FleetEvent[];
  readonly sessions: readonly MeasureSession[];
  /** Messages: the time, the sender, the recipient and the tag devd gave it (null: none). */
  readonly messages: readonly {
    readonly at: number;
    readonly from: string;
    readonly to: string;
    readonly tag: string | null;
  }[];
  /** The counted turns of the sessions. A standing session (EM, TL, operator) counts by them; any other counts the turns up to the end of the report, else its stored totals. */
  readonly turns: readonly MeasureTurn[];
  readonly cardRepos: Readonly<Record<string, string>>;
  readonly machineRepos: Readonly<Record<string, readonly string[]>>;
};

export type Measure = {
  readonly name: string;
  readonly unit: string;
  /** The value over the whole window; null: no data. */
  readonly value: number | null;
  /** One value per day of the window, oldest first; null: no data. */
  readonly daily: readonly (number | null)[];
};

type MeasureGroup = { readonly name: string; readonly measures: readonly Measure[] };

export type TopSession = {
  readonly session: string;
  readonly role: string;
  readonly card: string | null;
  readonly new_tokens: number;
  readonly cached_tokens: number;
};

export type Measures = {
  readonly end: string;
  readonly days: number;
  readonly groups: readonly MeasureGroup[];
  /** The sessions with the most new tokens: over the window, and per day. */
  readonly top_sessions: {
    readonly value: readonly TopSession[] | null;
    readonly daily: readonly (readonly TopSession[] | null)[];
  };
};

/** A span of time, open at `from` and closed at `to`. */
type Span = { readonly from: number; readonly to: number };

const inSpan = (span: Span, at: number): boolean => at > span.from && at <= span.to;
const round = (n: number, places = 2): number => {
  const k = 10 ** places;
  return Math.round(n * k) / k;
};
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const NOT_PRICED = { price: () => null, provider: () => "none" };

/** The median; null with no values. */
function medianOf(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[mid] ?? null)
    : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

type Attempt = {
  at: number;
  card: string;
  stage: string;
  outcome: string;
  ms: number;
  tree: string | null;
};

/** What every group of measures reads: the rows, the events up to `end` and the spans. */
type Ctx = {
  readonly input: MeasureInput;
  readonly end: number;
  readonly events: readonly FleetEvent[];
  readonly spans: readonly Span[];
  readonly whole: Span;
  readonly sessions: ReadonlyMap<string, MeasureSession>;
  readonly of: (...kinds: string[]) => FleetEvent[];
  /** A count: null when the span holds no record at all. */
  readonly count: (span: Span, n: number) => number | null;
  readonly measure: (name: string, unit: string, f: (span: Span) => number | null) => Measure;
};

const byPerson = (by: unknown): boolean =>
  typeof by === "string" && by !== "tick" && by !== "unknown";

/** The time of the first event of each card, by the card of the event. */
function firstByCard(events: readonly FleetEvent[]): Map<string, number> {
  const first = new Map<string, number>();
  for (const e of events) {
    const card = str(e.data.card);
    if (card !== null && !first.has(card)) first.set(card, e.at);
  }
  return first;
}

/** True when the tick, or a restart of the card, followed the stop within `RESTART_MS`. */
function restartedAfter(c: Ctx, stop: FleetEvent, id: string, card: string): boolean {
  const soon = (at: number) => at > stop.at && at <= stop.at + RESTART_MS;
  const resumed = c.events.some(
    (x) =>
      soon(x.at) &&
      x.data.session === id &&
      (x.kind === "session.auto-resume" ||
        x.kind === "tick.wait-resume" ||
        (x.kind === "session.resume" && x.data.by === "tick")),
  );
  return (
    resumed ||
    c.input.sessions.some((s) => s.card_id === card && soon(s.started_at)) ||
    c.of("card.landed").some((x) => x.data.card === card && soon(x.at))
  );
}

/** The Engineer session and open card of a tick-rule or idle stop; null for any other exit. */
function stoppedCard(
  c: Ctx,
  exit: FleetEvent,
  firstDone: ReadonlyMap<string, number>,
): { id: string; card: string } | null {
  if (str(exit.data.rule) === null && exit.data.reason !== "idle") return null;
  const id = str(exit.data.session);
  const row = id === null ? undefined : c.sessions.get(id);
  const card = row?.card_id ?? null;
  if (id === null || card === null || row?.role !== "engineer") return null;
  const doneAt = firstDone.get(card);
  return doneAt !== undefined && doneAt <= exit.at ? null : { id, card };
}

/**
 * Stops of an open card's Engineer by a tick rule or idle, that nothing restarted in an hour.
 * A stop counts once the hour has passed at the end of the report: a stop of the last hour is
 * not yet known to be one, and the next reading counts it.
 */
function stopsWithNoRestart(c: Ctx, span: Span, firstDone: ReadonlyMap<string, number>): number {
  return c.of("session.exit").filter((e) => {
    if (!inSpan(span, e.at) || e.at + RESTART_MS > c.end) return false;
    const stopped = stoppedCard(c, e, firstDone);
    return stopped !== null && !restartedAfter(c, e, stopped.id, stopped.card);
  }).length;
}

/**
 * Messages the owner sent through devd plus the prompts a person typed. A prompt recorded
 * before typed and delivered prompts were told apart has no `source`: a span that holds one
 * has no value, because its count would mix devd's own lines with the owner's.
 */
function ownerMessages(
  c: Ctx,
  span: Span,
  prompts: readonly FleetEvent[],
  owned: (m: MeasureInput["messages"][number]) => boolean,
): number | null {
  const inside = prompts.filter((e) => inSpan(span, e.at));
  if (inside.some((e) => e.data.source === undefined)) return null;
  const typed = inside.filter((e) => e.data.source === "person").length;
  return c.count(
    span,
    c.input.messages.filter((m) => inSpan(span, m.at) && owned(m)).length + typed,
  );
}

function autonomy(c: Ctx, firstDone: ReadonlyMap<string, number>): MeasureGroup {
  const { of, count, measure, input } = c;
  const prompts = of("owner_prompt", "session.owner-prompt");
  const stops = of("session.stop-reason");
  const resumes = of("session.resume");
  const starts = of("session.start");
  const started = new Set(starts.map((e) => str(e.data.session)));
  const owned = (m: MeasureInput["messages"][number]) =>
    m.from === "owner" && m.tag === null && m.to !== "owner";
  return {
    name: "autonomy",
    measures: [
      measure("owner_prompt_count", "count", (s) =>
        count(s, prompts.filter((e) => inSpan(s, e.at)).length),
      ),
      measure("owner_messages", "count", (s) => ownerMessages(c, s, prompts, owned)),
      measure("stops_by_person", "count", (s) =>
        count(s, stops.filter((e) => inSpan(s, e.at) && byPerson(e.data.actor)).length),
      ),
      measure("resumes_by_person", "count", (s) =>
        count(s, resumes.filter((e) => inSpan(s, e.at) && byPerson(e.data.by)).length),
      ),
      measure("starts_by_person", "count", (s) =>
        count(s, starts.filter((e) => inSpan(s, e.at) && byPerson(e.data.by)).length),
      ),
      measure("resumes_unknown", "count", (s) =>
        count(s, resumes.filter((e) => inSpan(s, e.at) && str(e.data.by) === null).length),
      ),
      measure("starts_unknown", "count", (s) =>
        count(
          s,
          input.sessions.filter((r) => inSpan(s, r.started_at) && !started.has(r.session_id))
            .length,
        ),
      ),
      measure("stops_with_no_restart", "count", (s) =>
        count(s, stopsWithNoRestart(c, s, firstDone)),
      ),
    ],
  };
}

/** The idle Engineer slot-hours of a span while ready cards wait, as the fleet report counts them. */
function idleSlotHours(c: Ctx, span: Span): number | null {
  const fleet = buildFleet({
    window: { start: span.from, end: span.to },
    events: c.events,
    sessions: c.input.sessions,
    cardClasses: new Map(),
    cardRepos: new Map(Object.entries(c.input.cardRepos)),
    machineRepos: new Map(
      Object.entries(c.input.machineRepos).map(([m, repos]) => [m, new Set(repos)]),
    ),
    turns: [],
    pricer: NOT_PRICED,
    capacity: c
      .of("capacity.set")
      .filter((e) => typeof e.data.slots === "number")
      .map((e) => ({
        at: e.at,
        slots: Number(e.data.slots),
        ...(typeof e.data.machine === "string" ? { machine: e.data.machine } : {}),
      })),
    version: "",
  }).totals;
  if (fleet.configured_slot_hours === 0 && fleet.unknown_capacity_hours > 0) return null;
  return round(fleet.preventable_slot_minutes / 60, 1);
}

/** The hours from each card's first Engineer session to its first PASS, for first PASSes in the span. */
function hoursToPass(c: Ctx, span: Span, firstPass: ReadonlyMap<string, number>): number[] {
  return [...firstPass].flatMap(([card, at]) => {
    if (!inSpan(span, at)) return [];
    const first = Math.min(
      ...c.input.sessions
        .filter((s) => s.card_id === card && s.role === "engineer" && !s.verifier)
        .map((s) => s.started_at),
    );
    return Number.isFinite(first) && first <= at ? [(at - first) / HOUR] : [];
  });
}

function throughput(
  c: Ctx,
  firstDone: ReadonlyMap<string, number>,
  firstPass: ReadonlyMap<string, number>,
): MeasureGroup {
  const { count, measure } = c;
  const done = c.of("card.moved").filter((e) => e.data.state === "done");
  const pick = (f: (v: number[]) => number | null) => (s: Span) => {
    const v = f(hoursToPass(c, s, firstPass));
    return v === null ? null : round(v);
  };
  return {
    name: "throughput",
    measures: [
      measure("cards_finished", "count", (s) =>
        count(s, new Set(done.filter((e) => inSpan(s, e.at)).map((e) => e.data.card)).size),
      ),
      measure("cards_verified", "count", (s) =>
        count(s, [...firstPass.values()].filter((at) => inSpan(s, at)).length),
      ),
      measure("cards_done_24h_no_pass", "count", (s) =>
        count(
          s,
          [...firstDone].filter(([card, at]) => inSpan(s, at + NO_PASS_MS) && !firstPass.has(card))
            .length,
        ),
      ),
      measure("first_session_to_pass_median", "hours", pick(medianOf)),
      measure(
        "first_session_to_pass_p90",
        "hours",
        pick((v) => percentile(v, 90)),
      ),
      measure("idle_slot_hours_while_ready_wait", "hours", (s) => idleSlotHours(c, s)),
    ],
  };
}

function attemptsOf(c: Ctx): Attempt[] {
  return c.of("verify.attempt").flatMap((e) => {
    const card = str(e.data.card);
    const ms = e.data.duration_ms;
    if (card === null || typeof ms !== "number") return [];
    const stage = e.data.stage === "static" ? "static" : "full";
    return [
      {
        at: e.at,
        card,
        stage,
        outcome: str(e.data.outcome) ?? "inconclusive",
        ms,
        tree: str(e.data.tree),
      },
    ];
  });
}

/** The cards that have `least` or more of the rows; each row is `card` or `card\nkey`. */
function cardsWith(rows: readonly string[], least: number): number {
  const seen = new Map<string, number>();
  for (const key of rows) seen.set(key, (seen.get(key) ?? 0) + 1);
  return new Set([...seen].filter(([, n]) => n >= least).map(([key]) => key.split("\n")[0])).size;
}

const landedIn = (c: Ctx, span: Span): number =>
  new Set(
    c
      .of("card.landed")
      .filter((e) => inSpan(span, e.at))
      .map((e) => e.data.card),
  ).size;

/** The minutes the verifier sessions that started in the span ran. */
function verifierMinutes(c: Ctx, span: Span, exitAt: ReadonlyMap<string, number>): number {
  return c.input.sessions
    .filter((s) => s.verifier && inSpan(span, s.started_at))
    .reduce((n, s) => {
      const last = exitAt.get(s.session_id) ?? (s.status === "gone" ? s.started_at : span.to);
      return n + Math.max(0, Math.min(last, c.end) - s.started_at) / MINUTE;
    }, 0);
}

function efficiency(c: Ctx): MeasureGroup {
  const { count, measure } = c;
  const attempts = attemptsOf(c);
  const exitAt = new Map<string, number>();
  for (const e of c.of("session.exit")) {
    const id = str(e.data.session);
    if (id !== null) exitAt.set(id, e.at);
  }
  const verdictBy = new Set(c.of("pmv.verdict").map((e) => str(e.data.session)));
  const hours = (span: Span, pick: (a: Attempt) => boolean = () => true): number =>
    attempts.filter((a) => inSpan(span, a.at) && pick(a)).reduce((n, a) => n + a.ms, 0) / HOUR;
  const perLanded = (span: Span, n: number): number | null => {
    const landed = landedIn(c, span);
    return landed === 0 ? null : round(n / landed);
  };
  const stages: string[] = ["static", "full"];
  const outcomes: string[] = ["passed", "failed", "inconclusive"];
  const splits = stages.flatMap((stage) =>
    outcomes.map((outcome) =>
      measure(`gate_hours_${stage}_${outcome}`, "hours", (s) =>
        count(s, round(hours(s, (a) => a.stage === stage && a.outcome === outcome))),
      ),
    ),
  );
  const repeated = (s: Span): number => {
    const seen = new Map<string, number>();
    for (const a of attempts)
      if (inSpan(s, a.at) && a.stage === "full" && a.tree !== null)
        seen.set(`${a.card}\n${a.tree}`, (seen.get(`${a.card}\n${a.tree}`) ?? 0) + 1);
    return [...seen.values()].reduce((n, k) => n + Math.max(0, k - 1), 0);
  };
  const noVerdict = (s: Span): number =>
    c.input.sessions.filter(
      (v) =>
        v.verifier &&
        inSpan(s, v.started_at) &&
        exitAt.has(v.session_id) &&
        !verdictBy.has(v.session_id),
    ).length;
  const startRows = (s: Span): string[] =>
    c
      .of("verify.started")
      .filter((e) => inSpan(s, e.at) && str(e.data.card) !== null)
      .map((e) => `${str(e.data.card)}\n${str(e.data.commit)}`);
  const failedFull = (s: Span): string[] =>
    attempts
      .filter((a) => inSpan(s, a.at) && a.stage === "full" && a.outcome === "failed")
      .map((a) => a.card);
  return {
    name: "efficiency",
    measures: [
      measure("gate_hours", "hours", (s) => count(s, round(hours(s)))),
      measure("gate_hours_per_landed_card", "hours", (s) => perLanded(s, hours(s))),
      ...splits,
      measure("repeated_full_runs", "count", (s) => count(s, repeated(s))),
      measure("verifier_minutes_per_landed_card", "minutes", (s) =>
        perLanded(s, verifierMinutes(c, s, exitAt)),
      ),
      measure("verifiers_with_no_verdict", "count", (s) => count(s, noVerdict(s))),
      measure("cards_with_3_verifier_starts", "count", (s) => count(s, cardsWith(startRows(s), 3))),
      measure("cards_with_3_failed_full_runs", "count", (s) =>
        count(s, cardsWith(failedFull(s), 3)),
      ),
    ],
  };
}

export type Seg = UsageSegment & {
  readonly session: string;
  readonly cached: number;
  readonly fresh: number;
  /** The four token buckets of the segment. */
  readonly buckets: { input: number; cache_read: number; cache_write: number; output: number };
};

/** One segment per session at its start, from its usage up to `end`; a standing session has one per turn, at the turn time. */
export function segmentsOf(input: MeasureInput, end: number): Seg[] {
  const turnsOf = new Map<string, MeasureTurn[]>();
  /** The sessions with any turn row: their usage is known by time, so later turns are not theirs yet. */
  const timed = new Set<string>();
  for (const t of input.turns) {
    timed.add(t.session_id);
    if (t.at > end) continue;
    const own = turnsOf.get(t.session_id) ?? [];
    own.push(t);
    turnsOf.set(t.session_id, own);
  }
  return input.sessions.flatMap((s): Seg[] => {
    const role = s.verifier ? "verifier" : s.role;
    const turns = turnsOf.get(s.session_id) ?? [];
    if (isCoordinationRole(s.role)) {
      return turnSegments(s, turns).map((seg, i) => {
        const cached = turns[i]?.cache_read ?? 0;
        const buckets = {
          input: turns[i]?.input ?? 0,
          cache_read: cached,
          cache_write: turns[i]?.cache_write ?? 0,
          output: turns[i]?.output ?? 0,
        };
        return { ...seg, role, session: s.session_id, cached, fresh: seg.tokens - cached, buckets };
      });
    }
    // The usage of the turns up to `end`; only a row with no turn row at all has stored totals.
    const t = timed.has(s.session_id)
      ? {
          input: sum(turns, (x) => x.input),
          cache_read: sum(turns, (x) => x.cache_read),
          cache_write: sum(turns, (x) => x.cache_write),
          output: sum(turns, (x) => x.output),
        }
      : s.tokens;
    if (t === null) return [];
    const fresh = t.input + t.cache_write + t.output;
    if (fresh + t.cache_read === 0) return [];
    return [
      {
        role,
        card_id: s.card_id,
        started_at: s.started_at,
        tokens: fresh + t.cache_read,
        session: s.session_id,
        cached: t.cache_read,
        fresh,
        buckets: {
          input: t.input,
          cache_read: t.cache_read,
          cache_write: t.cache_write,
          output: t.output,
        },
      },
    ];
  });
}

const sum = <T>(rows: readonly T[], f: (row: T) => number): number =>
  rows.reduce((n, row) => n + f(row), 0);

/** The roles with a share of their own, besides the Engineer and the rest. */
const SHARE_ROLES: readonly string[] = ["engineer", "verifier", "tl", "em", "operator"];

/** The sessions with the most new tokens in the segments; null with none. */
function topOf(
  segs: readonly Seg[],
  sessions: ReadonlyMap<string, MeasureSession>,
): TopSession[] | null {
  const bySession = new Map<string, TopSession>();
  for (const g of segs) {
    const seen = bySession.get(g.session);
    bySession.set(g.session, {
      session: g.session,
      role: g.role ?? "unknown",
      card: sessions.get(g.session)?.card_id ?? null,
      new_tokens: (seen?.new_tokens ?? 0) + g.fresh,
      cached_tokens: (seen?.cached_tokens ?? 0) + g.cached,
    });
  }
  const list = [...bySession.values()]
    .sort((a, b) => b.new_tokens - a.new_tokens || a.session.localeCompare(b.session))
    .slice(0, TOP_SESSIONS);
  return list.length === 0 ? null : list;
}

function tokens(c: Ctx, segments: readonly Seg[]): MeasureGroup {
  const { measure } = c;
  const segsIn = (span: Span): Seg[] => segments.filter((g) => inSpan(span, g.started_at));
  const perCard = (span: Span, cached: boolean): number | null => {
    const landed = landedIn(c, span);
    if (landed === 0) return null;
    const direct = attribute(
      segsIn(span).map((g) => ({ ...g, tokens: cached ? g.cached : g.fresh })),
    );
    return round(direct.directTotal / landed, 0);
  };
  const share = (span: Span, mine: (role: string) => boolean): number | null => {
    const segs = segsIn(span);
    const total = segs.reduce((n, g) => n + g.fresh, 0);
    if (total === 0) return null;
    const part = segs.filter((g) => mine(g.role ?? "")).reduce((n, g) => n + g.fresh, 0);
    return round((part * 100) / total, 1);
  };
  return {
    name: "tokens",
    measures: [
      measure("new_tokens_per_landed_card", "tokens", (s) => perCard(s, false)),
      measure("cached_read_tokens_per_landed_card", "tokens", (s) => perCard(s, true)),
      ...SHARE_ROLES.map((role) =>
        measure(`new_token_share_${role}`, "percent", (s) => share(s, (r) => r === role)),
      ),
      measure("new_token_share_other", "percent", (s) => share(s, (r) => !SHARE_ROLES.includes(r))),
    ],
  };
}

/** The measures of the `days` days that end at `end`. */
export function computeMeasures(input: MeasureInput, end: number, days: number): Measures {
  const start = end - days * DAY;
  const events = input.events.filter((e) => e.at <= end);
  const spans: Span[] = Array.from({ length: days }, (_, k) => ({
    from: start + k * DAY,
    to: start + (k + 1) * DAY,
  }));
  const whole: Span = { from: start, to: end };
  const hasData = (span: Span): boolean =>
    events.some((e) => inSpan(span, e.at)) ||
    input.messages.some((m) => inSpan(span, m.at)) ||
    input.sessions.some((s) => inSpan(span, s.started_at));
  const c: Ctx = {
    input,
    end,
    events,
    spans,
    whole,
    sessions: new Map(input.sessions.map((s) => [s.session_id, s])),
    of: (...kinds) => events.filter((e) => kinds.includes(e.kind)),
    count: (span, n) => (hasData(span) ? n : null),
    measure: (name, unit, f) => ({ name, unit, value: f(whole), daily: spans.map(f) }),
  };
  const firstDone = firstByCard(c.of("card.moved").filter((e) => e.data.state === "done"));
  const firstPass = firstByCard(c.of("pmv.verdict").filter((e) => e.data.verdict === "PASS"));
  const segments = segmentsOf(input, end);
  const segsIn = (span: Span) => segments.filter((g) => inSpan(span, g.started_at));
  return {
    end: new Date(end).toISOString(),
    days,
    groups: [
      autonomy(c, firstDone),
      throughput(c, firstDone, firstPass),
      efficiency(c),
      tokens(c, segments),
    ],
    top_sessions: {
      value: topOf(segsIn(whole), c.sessions),
      daily: spans.map((s) => topOf(segsIn(s), c.sessions)),
    },
  };
}

const shown = (v: number | null): string => (v === null ? "no data" : String(v));

/** One line per measure: the window value, then the daily values; and the top sessions. */
export function retroMeasureLines(m: Measures): string[] {
  const top = m.top_sessions.value;
  const topLines =
    top === null
      ? ["  top sessions by new tokens: no data"]
      : top.map(
          (t, i) =>
            `  top session ${i + 1}: ${t.session} ${t.role} ${t.card ?? "no card"} new ${t.new_tokens} cached ${t.cached_tokens}`,
        );
  return m.groups.flatMap((g) => [
    `${g.name}:`,
    ...g.measures.map((x) => {
      const daily = x.daily.every((d) => d === null) ? "no data" : x.daily.map(shown).join(" ");
      return `  ${x.name} (${x.unit}): ${shown(x.value)} | daily ${daily}`;
    }),
    ...(g.name === "tokens" ? topLines : []),
  ]);
}

/** Everything `computeMeasures` reads, taken from the store for the window that ends at `end`. */
export function readMeasureInput(
  store: Pick<
    Store,
    "eventsOfKind" | "listSessions" | "listCards" | "turnsSince" | "ownerCommandMessages"
  >,
  config: Config,
  end: number,
  days: number,
): MeasureInput {
  const start = end - days * DAY;
  const seen = new Set<number>();
  const events = [
    ...store.eventsOfKind({ since: end - FLEET_READ_DAYS * 86_400_000 }, ...FLEET_EVENT_KINDS),
    ...store.eventsOfKind(
      { since: start - DAY },
      "owner_prompt",
      "session.stop-reason",
      "session.auto-resume",
      "tick.wait-resume",
      "session.start",
      "verify.attempt",
      "verify.started",
    ),
  ]
    .filter((e) => {
      if (seen.has(e.id)) return false;
      seen.add(e.id);
      return true;
    })
    .map((e) => ({ at: e.at, kind: e.kind, data: e.data }))
    .sort((a, b) => a.at - b.at);
  const rows = store.listSessions();
  return {
    events,
    sessions: rows.map((r) => ({
      session_id: r.session_id,
      role: r.role,
      card_id: r.card_id,
      project: r.project,
      machine: r.machine,
      runtime: r.runtime,
      status: r.status,
      started_at: r.started_at,
      verifier: r.verifier === true,
      tokens:
        r.input_tokens == null
          ? null
          : {
              input: r.input_tokens ?? 0,
              cache_read: r.cache_read_tokens ?? 0,
              cache_write: r.cache_creation_tokens ?? 0,
              output: r.output_tokens ?? 0,
            },
    })),
    messages: store
      .ownerCommandMessages(start)
      .map((m) => ({ at: m.at, from: m.from, to: m.to, tag: null })),
    turns: store.turnsSince(start).map((t) => ({
      session_id: t.session_id,
      at: t.at,
      input: t.input_tokens,
      cache_read: t.cache_read_tokens,
      cache_write: t.cache_creation_tokens,
      output: t.output_tokens,
    })),
    cardRepos: Object.fromEntries(store.listCards().map((c) => [c.card_id, c.repo])),
    machineRepos: Object.fromEntries(
      Object.entries(config.machines ?? {}).map(([name, m]) => [name, Object.keys(m.repos ?? {})]),
    ),
  };
}

/** Every retro reading covers this many days, whatever the retro's own schedule. */
export const MEASURE_DAYS = 7;

/** The four groups of measures and the request measures of `devd gap measures`. */
export type RetroReport = Measures & { readonly requests: GapMeasures };

/** The report of the `days` days that end at `end`, read from the store. */
export function retroReport(
  store: Store,
  config: Config,
  end: number,
  days: number = MEASURE_DAYS,
): RetroReport {
  return {
    ...computeMeasures(readMeasureInput(store, config, end, days), end, days),
    requests: gapMeasures(store, end, days),
  };
}
