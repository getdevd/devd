/**
 * The four top metrics per UTC day (throughput, autonomy, token efficiency, speed), the guards
 * beside them, and the pass rule that compares two windows. A day is `[00:00:00.000, next
 * 00:00:00.000)` UTC. A value is null ("no data") when the day holds nothing to measure,
 * never 0. `buildTop` and `compareTop` are pure; `readTopInput` reads the store.
 */
import type { Config } from "../core/config.ts";
import type { Store } from "../core/store.ts";
import { FLEET_EVENT_KINDS, percentile } from "./fleet.ts";
import {
  computeMeasures,
  type MeasureInput,
  readMeasureInput,
  type Seg,
  segmentsOf,
} from "./retro-measures.ts";

export const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

/** The guards. Those with no source yet are always null. */
export type Guards = {
  readonly cache_hit_rate: number | null;
  readonly owner_escalations: number | null;
  readonly replay_agreement: number | null;
  readonly harmful_wrong: number | null;
  readonly reopen_rate: number | null;
  readonly stalled_cards: number | null;
  readonly overdue_asks: number | null;
};

/** The numbers of one UTC day or of one window. */
export type TopValues = {
  readonly throughput: number | null;
  readonly autonomy: number | null;
  readonly token_efficiency: number | null;
  readonly speed_median: number | null;
  readonly speed_p90: number | null;
  readonly guards: Guards;
};

/** The five numbers that every switch wave is judged by; null when there is nothing to measure. */
export type WaveValues = {
  readonly done_cards: number | null;
  readonly cannot_judge_share: number | null;
  readonly stalls: number | null;
  readonly tokens_per_done_card: number | null;
  readonly standing_messages: number | null;
};

type TopDay = TopValues & WaveValues & { readonly day: string };

/** A day with the raw sums that a window value is rebuilt from. */
type DayRaw = TopDay & {
  readonly hours: readonly number[];
  readonly tokens: number;
  readonly buckets: { input: number; cache_read: number; cache_write: number };
  readonly verdicts: number;
  readonly cannot_judge: number;
};

export type TopReport = {
  readonly end: string;
  readonly days: readonly TopDay[];
  readonly window: TopValues & WaveValues & { readonly zero_intervention_days: number };
};

/** What `buildTop` reads: the measure input and every move and verdict event of all history. */
export type TopInput = {
  readonly measures: MeasureInput;
  readonly history: MeasureInput["events"];
  /** When each blocker with cause `stall` opened. */
  readonly stalls: readonly number[];
  /** When each message to a standing session was created, from any sender but the owner. */
  readonly standing: readonly number[];
};

const round = (n: number, places = 2): number => {
  const k = 10 ** places;
  return Math.round(n * k) / k;
};
/** The sum, or null when any part has no data. */
function allKnown(parts: readonly (number | null | undefined)[]): number | null {
  let total = 0;
  for (const p of parts) {
    if (p === null || p === undefined) return null;
    total += p;
  }
  return total;
}
const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[mid] ?? null)
    : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

const NO_GUARDS: Pick<
  Guards,
  "replay_agreement" | "harmful_wrong" | "reopen_rate" | "overdue_asks"
> = {
  replay_agreement: null,
  harmful_wrong: null,
  reopen_rate: null,
  overdue_asks: null,
};

/** The time of each card's first move to Done. */
function firstDone(history: MeasureInput["events"]): Map<string, number> {
  const done = new Map<string, number>();
  for (const e of history) {
    const card = e.data.card;
    if (e.kind !== "card.moved" || e.data.state !== "done") continue;
    if (typeof card !== "string" || card === "") continue;
    const seen = done.get(card);
    if (seen === undefined || e.at < seen) done.set(card, e.at);
  }
  return done;
}

/** The first Done and the first PASS of each card over `events`; a card with both is verified Done at the later. */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: one pass that keeps the first Done and the first PASS.
function verifiedAt(history: MeasureInput["events"]): Map<string, number> {
  const done = new Map<string, number>();
  const pass = new Map<string, number>();
  for (const e of history) {
    const card = e.data.card;
    if (typeof card !== "string" || card === "") continue;
    const into =
      e.kind === "card.moved" && e.data.state === "done"
        ? done
        : e.kind === "pmv.verdict" && e.data.verdict === "PASS"
          ? pass
          : null;
    if (into === null) continue;
    const seen = into.get(card);
    if (seen === undefined || e.at < seen) into.set(card, e.at);
  }
  const at = new Map<string, number>();
  for (const [card, d] of done) {
    const p = pass.get(card);
    if (p !== undefined) at.set(card, Math.max(d, p));
  }
  return at;
}

/** The start of each card's first non-verifier Engineer session. */
function pickOf(sessions: MeasureInput["sessions"]): Map<string, number> {
  const pick = new Map<string, number>();
  for (const s of sessions) {
    if (s.card_id === null || s.role !== "engineer" || s.verifier) continue;
    const seen = pick.get(s.card_id);
    if (seen === undefined || s.started_at < seen) pick.set(s.card_id, s.started_at);
  }
  return pick;
}

function cacheHitRate(b: { input: number; cache_read: number; cache_write: number }) {
  const all = b.input + b.cache_read + b.cache_write;
  return all === 0 ? null : b.cache_read / all;
}

/**
 * The wave counts of the day `[from, to)`. A day with no activity (`busy` false and nothing
 * counted) has null for the counts, never 0.
 */
function waveOfDay(
  input: TopInput,
  firstDoneAt: readonly number[],
  from: number,
  to: number,
  tokens: number,
  busy: boolean,
) {
  const inDay = (t: number) => t >= from && t < to;
  const done = firstDoneAt.filter(inDay).length;
  const verdicts = input.history.filter((e) => e.kind === "pmv.verdict" && inDay(e.at));
  const stalls = input.stalls.filter(inDay).length;
  const standing = input.standing.filter(inDay).length;
  const active = busy || done + verdicts.length + stalls + standing > 0;
  const cannotJudge = verdicts.filter((e) => e.data.verdict === "CANNOT_JUDGE").length;
  return {
    done_cards: active ? done : null,
    cannot_judge_share: verdicts.length === 0 ? null : cannotJudge / verdicts.length,
    stalls: active ? stalls : null,
    tokens_per_done_card: done === 0 ? null : tokens / done,
    standing_messages: active ? standing : null,
    verdicts: verdicts.length,
    cannot_judge: cannotJudge,
  };
}

/** The sum of the known values, or null when none is known. */
function sumKnown(rows: readonly (number | null)[]): number | null {
  const known = rows.filter((x): x is number => x !== null);
  return known.length === 0 ? null : sum(known);
}

/** The wave values of a window: sums, and ratios of the summed parts, not a mean of daily ratios. */
function waveOfWindow(raw: readonly DayRaw[]): WaveValues {
  const done = sumKnown(raw.map((d) => d.done_cards));
  const verdicts = sum(raw.map((d) => d.verdicts));
  return {
    done_cards: done,
    cannot_judge_share: verdicts === 0 ? null : sum(raw.map((d) => d.cannot_judge)) / verdicts,
    stalls: sumKnown(raw.map((d) => d.stalls)),
    tokens_per_done_card: done === null || done === 0 ? null : sum(raw.map((d) => d.tokens)) / done,
    standing_messages: sumKnown(raw.map((d) => d.standing_messages)),
  };
}

/**
 * The report of the `days` UTC days that end at `end` (a UTC midnight, exclusive). The
 * autonomy of a day is read from `computeMeasures` ending one millisecond before a midnight,
 * so its spans are `[midnight, next midnight)`.
 */
export function buildTop(input: TopInput, end: number, days: number): TopReport {
  const start = end - days * DAY_MS;
  const m = computeMeasures(input.measures, end - 1, days);
  const daily = (name: string): readonly (number | null)[] =>
    m.groups.flatMap((g) => g.measures).find((x) => x.name === name)?.daily ?? [];
  const finished = daily("cards_finished");
  const messages = daily("owner_messages");
  const manual = ["stops_by_person", "resumes_by_person", "starts_by_person"].map(daily);
  const at = verifiedAt(input.history);
  const pick = pickOf(input.measures.sessions);
  const firstDoneAt = [...firstDone(input.history).values()];
  const segments: Seg[] = segmentsOf(input.measures, end - 1);
  const raw: DayRaw[] = Array.from({ length: days }, (_, k) => {
    const from = start + k * DAY_MS;
    const to = from + DAY_MS;
    const cards = [...at].filter(([, t]) => t >= from && t < to);
    const hasData = finished[k] !== null && finished[k] !== undefined;
    const throughput = hasData ? cards.length : null;
    const hours = cards.flatMap(([card, t]) => {
      const p = pick.get(card);
      return p === undefined || p > t ? [] : [(t - p) / HOUR_MS];
    });
    const segs = segments.filter((g) => g.started_at >= from && g.started_at < to);
    const buckets = {
      input: sum(segs.map((g) => g.buckets.input)),
      cache_read: sum(segs.map((g) => g.buckets.cache_read)),
      cache_write: sum(segs.map((g) => g.buckets.cache_write)),
    };
    const tokens =
      buckets.input +
      buckets.cache_read +
      buckets.cache_write +
      sum(segs.map((g) => g.buckets.output));
    const w = waveOfDay(input, firstDoneAt, from, to, tokens, hasData || tokens > 0);
    const parts = [messages[k], ...manual.map((d) => d[k])];
    const escalations = messages[k] ?? null;
    return {
      day: new Date(from).toISOString().slice(0, 10),
      throughput,
      autonomy: allKnown(parts),
      token_efficiency: throughput === null || throughput === 0 ? null : tokens / throughput,
      speed_median: hours.length === 0 ? null : (median(hours) ?? 0),
      speed_p90: hours.length === 0 ? null : (percentile(hours, 90) ?? 0),
      guards: {
        cache_hit_rate: cacheHitRate(buckets),
        owner_escalations: escalations,
        stalled_cards: w.stalls,
        ...NO_GUARDS,
      },
      done_cards: w.done_cards,
      cannot_judge_share: w.cannot_judge_share,
      stalls: w.stalls,
      tokens_per_done_card: w.tokens_per_done_card,
      standing_messages: w.standing_messages,
      hours,
      tokens,
      buckets,
      verdicts: w.verdicts,
      cannot_judge: w.cannot_judge,
    };
  });
  const known = <T>(rows: readonly (T | null)[]): T[] => rows.filter((x): x is T => x !== null);
  const throughputs = known(raw.map((d) => d.throughput));
  const autonomies = known(raw.map((d) => d.autonomy));
  const escalations = known(raw.map((d) => d.guards.owner_escalations));
  const total = throughputs.length === 0 ? null : sum(throughputs);
  const hours = raw.flatMap((d) => d.hours);
  const buckets = {
    input: sum(raw.map((d) => d.buckets.input)),
    cache_read: sum(raw.map((d) => d.buckets.cache_read)),
    cache_write: sum(raw.map((d) => d.buckets.cache_write)),
  };
  return {
    end: new Date(end).toISOString(),
    days: raw.map(
      ({ hours: _h, tokens: _t, buckets: _b, verdicts: _v, cannot_judge: _c, ...day }) => day,
    ),
    window: {
      throughput: total,
      autonomy: autonomies.length === 0 ? null : sum(autonomies),
      zero_intervention_days: autonomies.filter((a) => a === 0).length,
      token_efficiency:
        total === null || total === 0 ? null : sum(raw.map((d) => d.tokens)) / total,
      speed_median: hours.length === 0 ? null : (median(hours) ?? 0),
      speed_p90: hours.length === 0 ? null : (percentile(hours, 90) ?? 0),
      guards: {
        cache_hit_rate: cacheHitRate(buckets),
        owner_escalations: escalations.length === 0 ? null : sum(escalations),
        stalled_cards: sumKnown(raw.map((d) => d.stalls)),
        ...NO_GUARDS,
      },
      ...waveOfWindow(raw),
    },
  };
}

const roundOr = (v: number | null, places: number): number | null =>
  v === null ? null : round(v, places);

/** The values for display: rounded, never used in a comparison. */
function displayed<T extends TopValues & WaveValues>(v: T): T {
  return {
    ...v,
    cannot_judge_share: roundOr(v.cannot_judge_share, 3),
    tokens_per_done_card: roundOr(v.tokens_per_done_card, 0),
    token_efficiency: roundOr(v.token_efficiency, 0),
    speed_median: roundOr(v.speed_median, 2),
    speed_p90: roundOr(v.speed_p90, 2),
    guards: { ...v.guards, cache_hit_rate: roundOr(v.guards.cache_hit_rate, 4) },
  };
}

/** The report with its numbers rounded for display; `compareTop` reads the full precision. */
export function displayTop(r: TopReport): TopReport {
  return { ...r, days: r.days.map(displayed), window: displayed(r.window) };
}

/** Which way a number is better. */
type Direction = "higher" | "lower";

type Verdict = "better" | "worse" | "same" | "n/a";

function judge(before: number | null, after: number | null, good: Direction): Verdict {
  if (before === null || after === null) return "n/a";
  if (before === after) return "same";
  return after > before === (good === "higher") ? "better" : "worse";
}

export type Comparison = {
  readonly verdict: "PASS" | "FLIP BACK";
  readonly reasons: readonly string[];
  readonly lines: readonly string[];
};

const TOP_METRICS: readonly [keyof Omit<TopValues, "guards">, Direction][] = [
  ["throughput", "higher"],
  ["autonomy", "lower"],
  ["token_efficiency", "lower"],
];

const GUARD_METRICS: readonly [keyof Guards, Direction][] = [
  ["cache_hit_rate", "higher"],
  ["owner_escalations", "lower"],
  ["replay_agreement", "higher"],
  ["reopen_rate", "lower"],
  ["stalled_cards", "lower"],
  ["overdue_asks", "lower"],
];

/**
 * The pass rule: the guards hold (none worse; harmful-wrong must be 0), none of the four is
 * worse, and at least one is better. A metric with no data in either window counts as neither.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: the pass rule reads as one list of checks.
export function compareTop(before: TopValues, after: TopValues): Comparison {
  const reasons: string[] = [];
  const lines: string[] = [];
  const shown = (v: number | null) => (v === null ? "no data" : String(round(v, 4)));
  let better = 0;
  const speedParts = [
    judge(before.speed_median, after.speed_median, "lower"),
    judge(before.speed_p90, after.speed_p90, "lower"),
  ];
  const speed: Verdict = speedParts.includes("worse")
    ? "worse"
    : speedParts.includes("better")
      ? "better"
      : speedParts.includes("same")
        ? "same"
        : "n/a";
  const tops: [string, Verdict, string][] = [
    ...TOP_METRICS.map(([k, good]): [string, Verdict, string] => [
      k,
      judge(before[k], after[k], good),
      `${shown(before[k])} -> ${shown(after[k])}`,
    ]),
    [
      "speed",
      speed,
      `median ${shown(before.speed_median)} -> ${shown(after.speed_median)}, p90 ${shown(before.speed_p90)} -> ${shown(after.speed_p90)}`,
    ],
  ];
  for (const [name, v, numbers] of tops) {
    lines.push(`${name}: ${v} (${numbers})`);
    if (v === "worse") reasons.push(`${name} is worse`);
    if (v === "better") better += 1;
  }
  for (const [k, good] of GUARD_METRICS) {
    const v = judge(before.guards[k], after.guards[k], good);
    lines.push(`guard ${k}: ${v} (${shown(before.guards[k])} -> ${shown(after.guards[k])})`);
    if (v === "worse") reasons.push(`guard ${k} is worse`);
  }
  const harmful = after.guards.harmful_wrong;
  lines.push(`guard harmful_wrong: ${harmful === null ? "no data" : harmful}`);
  if (harmful !== null && harmful !== 0) reasons.push("guard harmful_wrong is not 0");
  if (tops.every(([, v]) => v === "n/a")) reasons.push("no metric is comparable");
  else if (better === 0) reasons.push("no metric is better");
  return { verdict: reasons.length === 0 ? "PASS" : "FLIP BACK", reasons, lines };
}

/** The kinds the top metrics read, besides the fleet kinds. */
const EXTRA_KINDS = [
  "owner_prompt",
  "session.stop-reason",
  "session.auto-resume",
  "tick.wait-resume",
  "session.start",
  "verify.attempt",
  "verify.started",
];

/** A standing session: the EM, the operator, the chief of staff or a project's TL. */
function isStanding(addr: string): boolean {
  const bare = addr.startsWith("auto:") ? addr.slice(5) : addr;
  return bare === "em" || bare === "ops" || bare === "chief-of-staff" || bare.startsWith("tl:");
}

/** Everything `buildTop` reads for the `days` days that end at `end`; the moves and verdicts are read over all history. */
export function readTopInput(
  store: Pick<
    Store,
    | "eventsOfKind"
    | "listSessions"
    | "listCards"
    | "turnsSince"
    | "ownerCommandMessages"
    | "listBlockers"
    | "messagesSince"
  >,
  config: Config,
  end: number,
  days: number,
): TopInput {
  const start = end - days * DAY_MS;
  const base = readMeasureInput(store, config, end, days);
  const events = store
    .eventsOfKind({ since: start - DAY_MS }, ...FLEET_EVENT_KINDS, ...EXTRA_KINDS)
    .map((e) => ({ at: e.at, kind: e.kind, data: e.data }))
    .sort((a, b) => a.at - b.at);
  const history = store
    .eventsOfKind("card.moved", "pmv.verdict")
    .map((e) => ({ at: e.at, kind: e.kind, data: e.data }));
  const stalls = store
    .listBlockers({ all: true })
    .filter((b) => b.cause === "stall")
    .map((b) => b.opened_at);
  const standing = store
    .messagesSince(start)
    .filter((m) => m.from_addr !== "owner" && isStanding(m.to_addr))
    .map((m) => m.created_at);
  return { measures: { ...base, events }, history, stalls, standing };
}
