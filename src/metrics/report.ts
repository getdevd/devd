import { BUCKET_NAMES, CardClass, type CardRow, type SessionBuckets } from "../core/store.ts";

/** A measure is a number, or null when there is no data. Missing is never 0. */
type Measure = number | null;

export type CardLine = {
  readonly card_id: string;
  readonly repo: string;
  readonly card_class: CardClass | null;
  readonly spawn_time: Measure;
  readonly merge_time: Measure;
  readonly wall_time_minutes: Measure;
  readonly tokens: {
    readonly input: Measure;
    readonly cache_read: Measure;
    readonly cache_creation: Measure;
    readonly output: Measure;
    /** The sum of the four fields; null unless all four are present (a zero is present). */
    readonly total: Measure;
  };
  /** The card's token buckets as last read, over all its sessions; null when none was read. */
  readonly buckets: SessionBuckets | null;
  /** The sum of `turns` over the buckets; null when `buckets` is null. */
  readonly turns: Measure;
  /** `tokens.cache_creation / tokens.cache_read`; null when either is null or the reads are 0. */
  readonly cache_write_ratio: Measure;
  /** `"cache-churn"` when `cache_write_ratio` is over `CACHE_CHURN_RATIO`, else empty. */
  readonly flags: readonly string[];
  /** The card's review calls, from its `review.call` events; not part of `tokens`. */
  readonly review: ReviewLine;
  /** The card's `devd verify` attempts. Verify calls no model, so it has no tokens. */
  readonly verify: VerifyLine;
  /** `tokens.total` plus `review.total`; null when `tokens.total` is null. */
  readonly all_tokens_total: Measure;
  /** Times the card's Engineer blocked; always a count, never missing. */
  readonly blocks: number;
  /** Times a session of the card was resumed; always a count, never missing. */
  readonly resumes: number;
  /** Prompts the owner typed into sessions of the card; always a count, never missing. */
  readonly owner_prompts: number;
  /** What the outcome events say about the card's gates. */
  readonly scorecard: Scorecard;
};

/**
 * Per-card outcomes from the outcome events. A field is null when the events do not say; a
 * known zero is 0. A card with no event of any scorecard kind has null in every field.
 */
export type Scorecard = {
  /** Every `pmv.verdict`, oldest first; null when there is none. */
  readonly pmv: readonly string[] | null;
  /** Count of `spec.review` events whose row was stored; null when there is no such event. */
  readonly spec_rounds: number | null;
  /** Count of review rounds per head tree, from `review.verdict` events; null when there is none. */
  readonly review_rounds: Readonly<Record<string, number>> | null;
  /** Count of `review.finding-waived` events; 0 once the card has any scorecard event. */
  readonly waivers: number | null;
  /** Count of failed `verify.attempt` events per cause; null when there is no attempt. */
  readonly verify_failures: Readonly<Record<string, number>> | null;
  /** Asks to the owner from the card's Engineer; 0 once the card has any scorecard event. */
  readonly owner_asks: number | null;
};

/** Escaped defects over mature cards. The rate is null when no card is mature. */
export type DefectRate = {
  /** Later cards whose body has `Caused by: <id>` naming a mature card, counted per card pair. */
  readonly defects: number;
  /** Cards landed at or before now minus `MATURE_MS`. */
  readonly mature_cards: number;
  readonly rate: Measure;
};

/** A card is mature 14 days after it landed. */
export const MATURE_MS = 14 * 24 * 60 * 60 * 1000;

/** What the scorecard reads besides the events. */
export type ScoreInput = {
  readonly now: number;
  /** Owner asks per card id; a card with no entry has none. */
  readonly ownerAsks: ReadonlyMap<string, number>;
  /** Card body per card id, searched for `Caused by:`. */
  readonly bodies: ReadonlyMap<string, string>;
};

export type ReviewLine = {
  /** Every `review.call` event of the card, whatever its outcome. */
  readonly calls: number;
  /** Calls whose four token fields are all missing; they add 0 to the sums. */
  readonly unmetered_calls: number;
  readonly rate_limited: number;
  readonly no_verdict: number;
  readonly input: number;
  readonly cache_read: number;
  readonly cache_creation: number;
  readonly output: number;
  readonly total: number;
};

export type VerifyLine = {
  readonly attempts: number;
  readonly passed: number;
  readonly failed: number;
  readonly inconclusive: number;
  readonly duration_ms: number;
  /** The attempts by cause: a new tree, a repeat with the same outcome, a changed outcome, no tree. */
  readonly causes: VerifyCauses;
};

export type VerifyCauses = {
  readonly real: number;
  readonly flaky: number;
  readonly duplicate: number;
  readonly unknown: number;
};

/** One stored event: its kind and its parsed data. */
export type GateEvent = { readonly kind: string; readonly data: Readonly<Record<string, unknown>> };

export type ClassLine = {
  readonly card_class: CardClass | null;
  readonly cards: number;
  readonly median_wall_time_minutes: Measure;
  readonly median_tokens: Measure;
  readonly median_turns: Measure;
};

export type Report = {
  readonly cards: readonly CardLine[];
  readonly classes: readonly ClassLine[];
  /** Over all cards, not only the filtered ones. */
  readonly defects: DefectRate;
};

export type ReportFilter = {
  /** Keep cards whose merge time is at or after this time; cards with no merge time are left out. */
  readonly since?: number;
  readonly card?: string;
};

/** The bucket table of a card, or null when none of its sessions has one. */
export type BucketsOf = (cardId: string) => SessionBuckets | null;

/** Stop counts per card id. A card with no entry has no stops. */
export type StopCounts = ReadonlyMap<
  string,
  { readonly blocks: number; readonly resumes: number; readonly owner_prompts: number }
>;

export function tokenTotal(row: CardRow): Measure {
  const parts = [
    row.input_tokens,
    row.cache_read_tokens,
    row.cache_creation_tokens,
    row.output_tokens,
  ];
  let total = 0;
  for (const p of parts) {
    if (p === null) return null;
    total += p;
  }
  return total;
}

/** Median of the values that exist; null when none does. */
export function median(values: readonly Measure[]): Measure {
  const present = values.filter((v): v is number => v !== null).sort((a, b) => a - b);
  if (present.length === 0) return null;
  const mid = Math.floor(present.length / 2);
  const hi = present[mid] ?? 0;
  if (present.length % 2 === 1) return hi;
  const lo = present[mid - 1] ?? 0;
  return (lo + hi) / 2;
}

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const count = (v: unknown): number => (isCount(v) ? v : 0);

function reviewLine(card: string, events: readonly GateEvent[]): ReviewLine {
  const sums = { input: 0, cache_read: 0, cache_creation: 0, output: 0 };
  let calls = 0;
  let unmetered = 0;
  let rateLimited = 0;
  let noVerdict = 0;
  for (const e of events) {
    if (e.kind !== "review.call" || e.data.card !== card) continue;
    calls += 1;
    if (e.data.outcome === "rate-limited") rateLimited += 1;
    if (e.data.outcome === "no-verdict") noVerdict += 1;
    const [input, cacheRead, cacheCreation, output] = [
      e.data.input_tokens,
      e.data.cache_read_tokens,
      e.data.cache_creation_tokens,
      e.data.output_tokens,
    ];
    if (!isCount(input) || !isCount(cacheRead) || !isCount(cacheCreation) || !isCount(output)) {
      unmetered += 1;
      continue;
    }
    sums.input += input;
    sums.cache_read += cacheRead;
    sums.cache_creation += cacheCreation;
    sums.output += output;
  }
  const total = sums.input + sums.cache_read + sums.cache_creation + sums.output;
  return {
    calls,
    unmetered_calls: unmetered,
    rate_limited: rateLimited,
    no_verdict: noVerdict,
    ...sums,
    total,
  };
}

export function verifyLine(card: string, events: readonly GateEvent[]): VerifyLine {
  const line = { attempts: 0, passed: 0, failed: 0, inconclusive: 0, duration_ms: 0 };
  const causes = { real: 0, flaky: 0, duplicate: 0, unknown: 0 };
  const lastOutcome = new Map<string, unknown>();
  for (const e of events) {
    if (e.kind !== "verify.attempt" || e.data.card !== card) continue;
    line.attempts += 1;
    const tree = e.data.tree;
    if (typeof tree !== "string") causes.unknown += 1;
    else if (!lastOutcome.has(tree)) causes.real += 1;
    else if (lastOutcome.get(tree) === e.data.outcome) causes.duplicate += 1;
    else causes.flaky += 1;
    if (typeof tree === "string") lastOutcome.set(tree, e.data.outcome);
    line.duration_ms += count(e.data.duration_ms);
    if (e.data.outcome === "passed") line.passed += 1;
    else if (e.data.outcome === "failed") line.failed += 1;
    else if (e.data.outcome === "inconclusive") line.inconclusive += 1;
  }
  return { ...line, causes };
}

const SCORE_KINDS = new Set([
  "pmv.verdict",
  "spec.review",
  "review.verdict",
  "review.finding-waived",
  "review.waiver-rechecked",
  "verify.attempt",
]);

/**
 * The waivers that count: the owner's, and a TL's once the re-check kept it. A TL waiver is
 * `pending` on its event until then, and a removed one never counts.
 */
function countedWaivers(
  waived: readonly { readonly data: Record<string, unknown> }[],
  rechecked: readonly { readonly data: Record<string, unknown> }[],
): number {
  const own = waived.filter((e) => e.data.recheck !== "pending").length;
  return own + rechecked.filter((e) => e.data.kept === true).length;
}

/** The cause a failed verify is counted under. */
function verifyCause(code: unknown): string {
  if (code === "lint-failed") return "lint";
  if (code === "tests-failed") return "test";
  return typeof code === "string" ? code : "unknown";
}

/** Review rounds per head: a waiver's PASS repeats the round and head it covers, a carried PASS is no review. */
function roundsByHead(rounds: readonly GateEvent[]): Record<string, number> | null {
  const seen = new Set<string>();
  const byHead: Record<string, number> = {};
  for (const e of rounds) {
    if (e.data.carried === true) continue;
    const head = typeof e.data.head === "string" ? e.data.head : "unknown";
    const key = `${head}\n${String(e.data.round)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    byHead[head] = (byHead[head] ?? 0) + 1;
  }
  return seen.size === 0 ? null : byHead;
}

/** Failed verify attempts per cause; null when the card has no attempt. */
function failuresByCause(attempts: readonly GateEvent[]): Record<string, number> | null {
  if (attempts.length === 0) return null;
  const failures: Record<string, number> = {};
  for (const e of attempts) {
    if (e.data.outcome !== "failed") continue;
    const cause = verifyCause(e.data.error_code);
    failures[cause] = (failures[cause] ?? 0) + 1;
  }
  return failures;
}

function scorecard(card: string, events: readonly GateEvent[], ownerAsks: number): Scorecard {
  const mine = events.filter((e) => SCORE_KINDS.has(e.kind) && e.data.card === card);
  const of = (kind: string) => mine.filter((e) => e.kind === kind);
  const known = mine.length > 0;
  const pmv = of("pmv.verdict").map((e) => String(e.data.verdict));
  const spec = of("spec.review");
  return {
    pmv: pmv.length === 0 ? null : pmv,
    spec_rounds: spec.length === 0 ? null : spec.filter((e) => e.data.stored !== false).length,
    review_rounds: roundsByHead(of("review.verdict")),
    waivers: known
      ? countedWaivers(of("review.finding-waived"), of("review.waiver-rechecked"))
      : null,
    verify_failures: failuresByCause(of("verify.attempt")),
    owner_asks: known ? ownerAsks : null,
  };
}

const CAUSED_BY = /Caused by:\s*([A-Za-z][A-Za-z0-9]*-\d+)/gi;

/** The ids a card body names after `Caused by:`, once each. */
function causesOf(body: string): Set<string> {
  return new Set([...body.matchAll(CAUSED_BY)].map((m) => (m[1] ?? "").toUpperCase()));
}

/** A defect is a later card naming a mature card; a card naming itself, or an unknown id, adds none. */
export function defectRate(
  rows: readonly CardRow[],
  bodies: ReadonlyMap<string, string>,
  now: number,
): DefectRate {
  const byId = new Map(rows.map((r) => [r.card_id.toUpperCase(), r]));
  const mature = (r: CardRow) => r.merge_time !== null && r.merge_time <= now - MATURE_MS;
  const matureIds = new Set(rows.filter(mature).map((r) => r.card_id.toUpperCase()));
  let defects = 0;
  for (const later of rows) {
    for (const cause of causesOf(bodies.get(later.card_id) ?? "")) {
      const target = byId.get(cause);
      if (target === undefined || !matureIds.has(cause) || target.card_id === later.card_id)
        continue;
      if (
        later.merge_time !== null &&
        target.merge_time !== null &&
        later.merge_time <= target.merge_time
      )
        continue;
      defects += 1;
    }
  }
  return {
    defects,
    mature_cards: matureIds.size,
    rate: matureIds.size === 0 ? null : defects / matureIds.size,
  };
}

/** A card whose cache writes pass this share of its cache reads is flagged. */
const CACHE_CHURN_RATIO = 0.15;

function turnsOf(table: SessionBuckets | null): Measure {
  if (table === null) return null;
  return BUCKET_NAMES.reduce((n, name) => n + table[name].turns, 0);
}

function cacheWriteRatio(row: CardRow): Measure {
  const { cache_creation_tokens: writes, cache_read_tokens: reads } = row;
  if (writes === null || reads === null || reads === 0) return null;
  return writes / reads;
}

function toLine(
  row: CardRow,
  stops: StopCounts,
  events: readonly GateEvent[],
  buckets: BucketsOf,
  ownerAsks: number,
): CardLine {
  const review = reviewLine(row.card_id, events);
  const engineer = tokenTotal(row);
  const table = buckets(row.card_id);
  const ratio = cacheWriteRatio(row);
  return {
    card_id: row.card_id,
    repo: row.repo,
    card_class: row.card_class,
    spawn_time: row.spawn_time,
    merge_time: row.merge_time,
    wall_time_minutes: row.wall_time_ms === null ? null : row.wall_time_ms / 60_000,
    tokens: {
      input: row.input_tokens,
      cache_read: row.cache_read_tokens,
      cache_creation: row.cache_creation_tokens,
      output: row.output_tokens,
      total: engineer,
    },
    buckets: table,
    turns: turnsOf(table),
    cache_write_ratio: ratio,
    flags: ratio !== null && ratio > CACHE_CHURN_RATIO ? ["cache-churn"] : [],
    review,
    verify: verifyLine(row.card_id, events),
    all_tokens_total: engineer === null ? null : engineer + review.total,
    blocks: stops.get(row.card_id)?.blocks ?? 0,
    resumes: stops.get(row.card_id)?.resumes ?? 0,
    owner_prompts: stops.get(row.card_id)?.owner_prompts ?? 0,
    scorecard: scorecard(row.card_id, events, ownerAsks),
  };
}

function keep(row: CardRow, filter: ReportFilter): boolean {
  if (filter.card !== undefined && row.card_id !== filter.card) return false;
  if (filter.since !== undefined && (row.merge_time === null || row.merge_time < filter.since)) {
    return false;
  }
  return true;
}

function byMergeTime(a: CardLine, b: CardLine): number {
  if (a.merge_time !== b.merge_time) {
    if (a.merge_time === null) return 1;
    if (b.merge_time === null) return -1;
    return a.merge_time - b.merge_time;
  }
  return a.card_id < b.card_id ? -1 : a.card_id > b.card_id ? 1 : 0;
}

const CLASS_ORDER: readonly (CardClass | null)[] = [...CardClass.options, null];

export function buildReport(
  rows: readonly CardRow[],
  filter: ReportFilter,
  stops: StopCounts = new Map(),
  gateEvents: readonly GateEvent[] = [],
  buckets: BucketsOf = () => null,
  score: ScoreInput = { now: 0, ownerAsks: new Map(), bodies: new Map() },
): Report {
  const cards = rows
    .filter((r) => keep(r, filter))
    .map((r) => toLine(r, stops, gateEvents, buckets, score.ownerAsks.get(r.card_id) ?? 0))
    .sort(byMergeTime);
  const classes: ClassLine[] = [];
  for (const cls of CLASS_ORDER) {
    const members = cards.filter((c) => c.card_class === cls);
    if (members.length === 0) continue;
    classes.push({
      card_class: cls,
      cards: members.length,
      median_wall_time_minutes: median(members.map((m) => m.wall_time_minutes)),
      median_tokens: median(members.map((m) => m.tokens.total)),
      median_turns: median(members.map((m) => m.turns)),
    });
  }
  return { cards, classes, defects: defectRate(rows, score.bodies, score.now) };
}

/** One event row the actor report reads. */
export type ActorEvent = {
  readonly id: number;
  readonly kind: string;
  readonly at: number;
  readonly data: Readonly<Record<string, unknown>>;
};

/** The three counts of one actor role. */
export type ActorLine = {
  readonly role: string;
  readonly created: number;
  readonly edits_after_start: number;
  readonly failed_cards: number;
};

const ACTOR_ROLES = ["planner", "tl", "em", "eng", "owner", "unknown"];

/** The role of an actor name: `tl:<project>` is `tl`, `eng:<card>` is `eng`, no actor is `unknown`. */
export function actorRole(actor: unknown): string {
  if (typeof actor !== "string" || actor === "") return "unknown";
  if (actor.startsWith("tl:")) return "tl";
  if (actor.startsWith("eng:")) return "eng";
  return actor;
}

type Rev = { readonly id: number; readonly role: string };

const isFailure = (e: ActorEvent): boolean =>
  (e.kind === "pmv.verdict" && e.data.verdict === "FAIL") || e.kind === "card.proposed";

/** The author of the card's latest revision before the event `id`, else its creator, else unknown. */
function authorAt(revs: readonly Rev[] | undefined, creator: string | undefined, id: number) {
  return (revs ?? []).filter((r) => r.id < id).at(-1)?.role ?? creator ?? "unknown";
}

type Count = { created: number; edits: number; failed: number };

/** The counts of the role, added to the map on first use. */
function countOf(counts: Map<string, Count>, role: string): Count {
  let c = counts.get(role);
  if (c === undefined) {
    c = { created: 0, edits: 0, failed: 0 };
    counts.set(role, c);
  }
  return c;
}

type ActorState = {
  readonly creators: Map<string, string>;
  readonly revs: Map<string, Rev[]>;
  /** The id of the first failure event of each card. */
  readonly failures: Map<string, number>;
  readonly counts: Map<string, Count>;
};

/** Folds one event into the state. */
function actorStep(s: ActorState, e: ActorEvent, engineerStart: ReadonlyMap<string, number>) {
  const card = typeof e.data.card === "string" ? e.data.card : "";
  const role = actorRole(e.data.actor);
  if (card === "") return;
  if (e.kind === "card.created" && !s.creators.has(card)) {
    s.creators.set(card, role);
    countOf(s.counts, role).created += 1;
  } else if (e.kind === "card.text-rev") {
    s.revs.set(card, [...(s.revs.get(card) ?? []), { id: e.id, role }]);
    if (e.at >= (engineerStart.get(card) ?? Number.POSITIVE_INFINITY))
      countOf(s.counts, role).edits += 1;
  } else if (isFailure(e) && !s.failures.has(card)) {
    s.failures.set(card, e.id);
  }
}

/**
 * Per actor role: cards created, text edits made after the card's Engineer started, and cards
 * with a pmv FAIL or an Engineer proposal (its ask on a criterion). A failed card counts once,
 * against the author of its latest text revision before its first failure, else its creator.
 * `engineerStart` maps a card to the start time of its first Engineer.
 */
export function buildActorReport(
  events: readonly ActorEvent[],
  engineerStart: ReadonlyMap<string, number>,
): ActorLine[] {
  const s: ActorState = {
    creators: new Map(),
    revs: new Map(),
    failures: new Map(),
    counts: new Map(),
  };
  for (const e of [...events].sort((a, b) => a.at - b.at || a.id - b.id))
    actorStep(s, e, engineerStart);
  for (const [card, id] of s.failures)
    countOf(s.counts, authorAt(s.revs.get(card), s.creators.get(card), id)).failed += 1;
  const roles = [...ACTOR_ROLES, ...[...s.counts.keys()].filter((r) => !ACTOR_ROLES.includes(r))];
  return roles.map((role) => ({
    role,
    created: s.counts.get(role)?.created ?? 0,
    edits_after_start: s.counts.get(role)?.edits ?? 0,
    failed_cards: s.counts.get(role)?.failed ?? 0,
  }));
}

/** The text of `devd metrics cards`: one line per role. */
export function renderActorReport(lines: readonly ActorLine[]): string {
  return `${lines
    .map(
      (l) =>
        `${l.role}: created ${l.created}, edits after engineer start ${l.edits_after_start}, cards with a pmv FAIL or an engineer ask ${l.failed_cards}`,
    )
    .join("\n")}\n`;
}

/** The verify attempts of one machine. */
export type MachineLine = {
  readonly machine: string;
  /** Null when no attempt knew the type. */
  readonly machine_type: string | null;
  readonly cpus: number | null;
  readonly attempts: number;
  readonly duration_ms: number;
  /** Mean of the start loads; null when no attempt recorded one. */
  readonly mean_load_start: number | null;
  /** Highest peak load; null when no attempt recorded one. */
  readonly max_load_peak: number | null;
};

type MachineAcc = {
  type: string | null;
  cpus: number | null;
  n: number;
  ms: number;
  starts: number[];
  peak: number | null;
};

function addAttempt(m: MachineAcc, data: Record<string, unknown>): void {
  m.n += 1;
  m.ms += count(data.duration_ms);
  if (typeof data.machine_type === "string") m.type = data.machine_type;
  if (typeof data.cpus === "number") m.cpus = data.cpus;
  if (typeof data.load_start === "number") m.starts.push(data.load_start);
  const peak = data.load_peak;
  if (typeof peak === "number" && (m.peak === null || peak > m.peak)) m.peak = peak;
}

/** Verify attempts grouped by machine. An event with no `machine` field is left out. */
export function machineLines(events: readonly GateEvent[], card?: string): MachineLine[] {
  const by = new Map<string, MachineAcc>();
  for (const e of events) {
    if (e.kind !== "verify.attempt" || (card !== undefined && e.data.card !== card)) continue;
    const name = e.data.machine;
    if (typeof name !== "string") continue;
    const m = by.get(name) ?? { type: null, cpus: null, n: 0, ms: 0, starts: [], peak: null };
    by.set(name, m);
    addAttempt(m, e.data);
  }
  return [...by.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([machine, m]) => ({
      machine,
      machine_type: m.type,
      cpus: m.cpus,
      attempts: m.n,
      duration_ms: m.ms,
      mean_load_start:
        m.starts.length === 0 ? null : m.starts.reduce((a, b) => a + b, 0) / m.starts.length,
      max_load_peak: m.peak,
    }));
}
