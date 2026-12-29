import { join } from "node:path";
import { z } from "zod";
import { describeConfigError, devdHome, loadConfig } from "../core/config.ts";
import { CardId } from "../core/ids.ts";
import {
  BUCKET_NAMES,
  type BucketTokens,
  describeStoreError,
  type SessionBuckets,
  type SessionRow,
  Store,
  type TurnRow,
} from "../core/store.ts";
import { type Contribution, contributionLine, contributionsOf } from "../metrics/contributions.ts";
import {
  buildCost,
  type CostReport,
  type CostSession,
  costLines,
  type SessionTurns,
} from "../metrics/cost.ts";
import { datedPricer, readPriceRows, tableDate } from "../metrics/prices.ts";
import {
  buildActorReport,
  buildReport,
  type CardLine,
  type ClassLine,
  type MachineLine,
  machineLines,
  type Report,
  renderActorReport,
} from "../metrics/report.ts";
import {
  attribute,
  coordinationPerLanded,
  inWindow,
  isCoordinationRole,
  sessionSegments,
  type TokensPerLanded,
  tokensPerLandedCard,
  type UsageSegment,
  weekEnd,
  weekShare,
  weekStart,
} from "../metrics/usage.ts";
import { registerUsageSource, usageSourceFor } from "../metrics/usage-source.ts";
import { claudeProjectsDir } from "../sessions/claude/transcript.ts";
import { claudeUsageSource } from "../sessions/claude/usage-source.ts";
import { parseFlags } from "./args.ts";
import { type CliDeps, EXIT_OK, EXIT_USAGE } from "./deps.ts";

const NO_DATA = "no data";

/**
 * Parses --since: `HH:MM` (today, local time, by the injected clock), an ISO date,
 * or an ISO date-time. Returns epoch milliseconds, or null when it cannot be read.
 */
export function parseSince(text: string, nowMs: number): number | null {
  const hm = /^(\d{1,2}):(\d{2})$/.exec(text);
  if (hm !== null) {
    const h = Number(hm[1]);
    const m = Number(hm[2]);
    if (h > 23 || m > 59) return null;
    const day = new Date(nowMs);
    day.setHours(h, m, 0, 0);
    return day.getTime();
  }
  if (!/^\d{4}-\d{2}-\d{2}/.test(text)) return null;
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? null : ms;
}

const shown = (v: number | null) => (v === null ? NO_DATA : v);
const shownTime = (v: number | null) => (v === null ? NO_DATA : new Date(v).toISOString());
const shownClass = (v: string | null) => v ?? NO_DATA;

const bucketTotal = (b: BucketTokens) =>
  b.input_tokens + b.cache_read_tokens + b.cache_creation_tokens + b.output_tokens;

function bucketsJson(table: SessionBuckets | null) {
  if (table === null) return NO_DATA;
  return Object.fromEntries(
    BUCKET_NAMES.map((name) => {
      const b = table[name];
      return [
        name,
        {
          turns: b.turns,
          input: b.input_tokens,
          cache_read: b.cache_read_tokens,
          cache_creation: b.cache_creation_tokens,
          output: b.output_tokens,
          total: bucketTotal(b),
        },
      ];
    }),
  );
}

/** One line per bucket with turns, most tokens first; the share is of the card's bucket tokens. */
function bucketLines(table: SessionBuckets | null): string[] {
  if (table === null) return [];
  const listed = BUCKET_NAMES.map((name, i) => ({ name, i, b: table[name] }))
    .filter((x) => x.b.turns > 0)
    .map((x) => ({ ...x, total: bucketTotal(x.b) }));
  const all = BUCKET_NAMES.reduce((n, name) => n + bucketTotal(table[name]), 0);
  listed.sort((a, b) => b.total - a.total || a.i - b.i);
  return listed.map(
    (x) =>
      `  ${x.name}  ${x.b.turns} turns  ${x.total} tokens  ` +
      `${all === 0 ? 0 : Math.round((x.total * 100) / all)} %`,
  );
}

function cardJson(c: CardLine) {
  return {
    card_id: c.card_id,
    repo: c.repo,
    card_class: shownClass(c.card_class),
    spawn_time: shownTime(c.spawn_time),
    merge_time: shownTime(c.merge_time),
    wall_time_minutes: shown(c.wall_time_minutes),
    tokens: {
      input: shown(c.tokens.input),
      cache_read: shown(c.tokens.cache_read),
      cache_creation: shown(c.tokens.cache_creation),
      output: shown(c.tokens.output),
      total: shown(c.tokens.total),
    },
    buckets: bucketsJson(c.buckets),
    turns: shown(c.turns),
    cache_write_ratio: shown(
      c.cache_write_ratio === null ? null : Math.round(c.cache_write_ratio * 10_000) / 10_000,
    ),
    flags: c.flags,
    review: c.review,
    verify: c.verify,
    all_tokens_total: shown(c.all_tokens_total),
    blocks: c.blocks,
    resumes: c.resumes,
    owner_prompts: c.owner_prompts,
    scorecard: c.scorecard,
  };
}

function classJson(c: ClassLine) {
  return {
    card_class: shownClass(c.card_class),
    cards: c.cards,
    median_wall_time_minutes: shown(c.median_wall_time_minutes),
    median_tokens: shown(c.median_tokens),
    median_turns: shown(c.median_turns),
  };
}

function cardText(c: CardLine): string {
  const t = c.tokens;
  return (
    `${c.card_id}  repo ${c.repo}  class ${shownClass(c.card_class)}  ` +
    `wall ${shown(c.wall_time_minutes)}${c.wall_time_minutes === null ? "" : " min"}  ` +
    `tokens ${shown(t.total)} (input ${shown(t.input)}, cache read ${shown(t.cache_read)}, ` +
    `cache creation ${shown(t.cache_creation)}, output ${shown(t.output)})  ` +
    `review ${c.review.total} tokens (${c.review.calls} calls, ${c.review.unmetered_calls} unmetered)  ` +
    `verify ${c.verify.attempts} attempts ${c.verify.duration_ms / 1000} s ` +
    `(real ${c.verify.causes.real}, flaky ${c.verify.causes.flaky}, ` +
    `duplicate ${c.verify.causes.duplicate}, unknown ${c.verify.causes.unknown})  ` +
    `turns ${shown(c.turns)}  cache writes ${
      c.cache_write_ratio === null
        ? NO_DATA
        : `${(c.cache_write_ratio * 100).toFixed(1)} % of reads`
    }  ` +
    (c.flags.length === 0 ? "" : `flags ${c.flags.join(", ")}  `) +
    `merged ${shownTime(c.merge_time)}  blocks ${c.blocks}  resumes ${c.resumes}  owner prompts ${c.owner_prompts}`
  );
}

function classText(c: ClassLine): string {
  const wall = c.median_wall_time_minutes;
  return (
    `class ${shownClass(c.card_class)}: ${c.cards} card(s), median wall ` +
    `${shown(wall)}${wall === null ? "" : " min"}, median tokens ${shown(c.median_tokens)}, ` +
    `median turns ${shown(c.median_turns)}`
  );
}

interface UsageReport {
  window: { start: number; end: number };
  direct: Record<string, number>;
  coordination: number;
  coordination_per_landed_card: number | null;
  coordination_per_landed_card_note: string | null;
  unattributed: number;
  week_tokens: number;
  weekly_limit: number | null;
  week_share_percent: number | null;
  week_share_note: string | null;
  tokens_per_landed_card_24h: number | null;
  /** The distinct cards that landed in the 24 hours: the divisor of the figure above. */
  landed_cards_24h: number;
}

/** The usage report; with no token usage every figure is 0 and the share is null or 0 %. */
function buildUsage(
  segments: readonly UsageSegment[],
  landings: readonly number[],
  limit: number | undefined,
  since: number | undefined,
  nowMs: number,
  card: string | undefined,
  per24h: TokensPerLanded,
): UsageReport {
  const start = since ?? weekStart(nowMs);
  const end = weekEnd(nowMs);
  const window = attribute(inWindow(segments, start, end));
  const week = attribute(inWindow(segments, weekStart(nowMs), end));
  const share = weekShare(week.total, limit);
  const per = coordinationPerLanded(window.coordination, landings, start, end);
  return {
    window: { start, end },
    direct: Object.fromEntries(
      [...window.direct].filter(([id]) => card === undefined || id === card),
    ),
    coordination: window.coordination,
    coordination_per_landed_card: per,
    coordination_per_landed_card_note: per === null ? "no card landed in the window" : null,
    unattributed: window.unattributed,
    week_tokens: week.total,
    weekly_limit: limit ?? null,
    week_share_percent: share,
    week_share_note: share === null ? "usage.weekly_limit is not configured" : null,
    tokens_per_landed_card_24h: per24h.per_card,
    landed_cards_24h: per24h.cards,
  };
}

function usageText(u: UsageReport): string[] {
  const shownNull = (v: number | null, note: string | null) =>
    v === null ? `null (${note})` : String(v);
  return [
    `usage window ${new Date(u.window.start).toISOString()} to ${new Date(u.window.end).toISOString()}`,
    ...Object.entries(u.direct).map(([id, n]) => `direct ${id}: ${n} tokens`),
    `coordination: ${u.coordination} tokens`,
    `coordination per landed card: ${shownNull(u.coordination_per_landed_card, u.coordination_per_landed_card_note)}`,
    `unattributed: ${u.unattributed} tokens`,
    `tokens per landed card (24 h): ${u.tokens_per_landed_card_24h ?? "null (no card landed in 24 hours)"}`,
    `week share: ${shownNull(u.week_share_percent, u.week_share_note)}${u.week_share_percent === null ? "" : " %"}` +
      ` (${u.week_tokens} tokens this UTC week)`,
  ];
}

function machineText(m: MachineLine): string {
  const num = (v: number | null) => (v === null ? NO_DATA : v.toFixed(2));
  return (
    `machine ${m.machine}${m.machine_type === null ? "" : ` (${m.machine_type})`}: ` +
    `${m.cpus ?? NO_DATA} cpus, verify ${m.attempts} attempts ${m.duration_ms / 1000} s, ` +
    `mean start load ${num(m.mean_load_start)}, highest peak load ${num(m.max_load_peak)}`
  );
}

function render(
  report: Report,
  json: boolean,
  withBuckets: boolean,
  usage: UsageReport,
  sessionPrompts: number,
  cost: CostReport,
  machines: readonly MachineLine[] = [],
  contributions: readonly Contribution[] = [],
): string {
  if (json) {
    const attention = {
      owner_prompts: report.cards.reduce((n, c) => n + c.owner_prompts, 0) + sessionPrompts,
      cards: report.cards.length,
      cards_without_prompts: report.cards
        .filter((c) => c.owner_prompts === 0)
        .map((c) => c.card_id),
    };
    const body = {
      cards: report.cards.map(cardJson),
      classes: report.classes.map(classJson),
      defects: report.defects,
      attention,
      usage,
      cost,
      ...(contributions.length === 0 ? {} : { contributions }),
      ...(machines.length === 0 ? {} : { machines }),
    };
    return `${JSON.stringify(body, null, 2)}\n`;
  }
  const lines = [
    ...report.cards.flatMap((c) => [cardText(c), ...(withBuckets ? bucketLines(c.buckets) : [])]),
    ...report.classes.map(classText),
  ];
  lines.push(...usageText(usage));
  lines.push(...machines.map(machineText));
  lines.push(...contributions.map(contributionLine));
  if (cost.total.turns > 0 || cost.unpriced_sessions.length > 0) lines.push(...costLines(cost));
  if (report.cards.length > 0) {
    const blocks = report.cards.reduce((n, c) => n + c.blocks, 0);
    const resumes = report.cards.reduce((n, c) => n + c.resumes, 0);
    lines.push(`stops: ${blocks} blocks, ${resumes} resumes over ${report.cards.length} card(s)`);
    const prompts = report.cards.reduce((n, c) => n + c.owner_prompts, 0) + sessionPrompts;
    const none = report.cards.filter((c) => c.owner_prompts === 0).length;
    lines.push(
      `attention: ${prompts} owner prompts over ${report.cards.length} card(s), ${none} with none`,
    );
  }
  return lines.length === 0 ? "no cards\n" : `${lines.join("\n")}\n`;
}

const MetricsFlags = z.strictObject({
  since: z.string().optional(),
  card: CardId.optional(),
  json: z.boolean().optional(),
  buckets: z.boolean().optional(),
});

/** The part of a session row that the cost input reads. */
export interface CostInputRow extends CostSession {
  readonly input_tokens: number | null;
  readonly cache_read_tokens: number | null;
  readonly cache_creation_tokens: number | null;
  readonly output_tokens: number | null;
  readonly launch_model?: string | null | undefined;
}

/**
 * The cost input of one session. Its stored turn rows come first: each turn is priced by its
 * own model, so a session that changed model is costed right, and no launch setting is read.
 * A session with no turn rows is read from its transcript when its runtime has an adapter;
 * else (an older worker session) its stored totals are one turn of its launch model, or of no
 * model when it has none. The price table is keyed by the model's provider (`claude`).
 */
export function sessionCostInput(
  r: CostInputRow,
  turnRows: readonly TurnRow[],
  lookup: typeof usageSourceFor = usageSourceFor,
): SessionTurns {
  if (turnRows.length > 0)
    return {
      session: r,
      turns: turnRows.map((t) => ({
        runtime: t.tool ?? "claude",
        model: t.model,
        at: t.at,
        input: t.input_tokens,
        cache_read: t.cache_read_tokens,
        cache_write: t.cache_creation_tokens,
        output: t.output_tokens,
      })),
    };
  const source = lookup(r.runtime);
  if (source !== null) {
    const turns = source.turns(r);
    return turns === null
      ? { session: r, turns, reason: `no usage found for ${r.runtime} session ${r.session_id}` }
      : { session: r, turns };
  }
  const { input_tokens: i, cache_read_tokens: cr, cache_creation_tokens: cw, output_tokens: o } = r;
  if (i === null || cr === null || cw === null || o === null)
    return { session: r, turns: null, reason: "no usage found" };
  return {
    session: r,
    turns: [
      {
        runtime: "claude",
        model: r.launch_model ?? null,
        at: r.started_at,
        input: i,
        cache_read: cr,
        cache_write: cw,
        output: o,
      },
    ],
  };
}

const DAY_MS = 24 * 3_600_000;

/** The `card.landed` events of the last 24 hours, as card and time. */
export function landedCardEvents(
  store: Store,
  now: number,
): { readonly card: string; readonly at: number }[] {
  return store
    .eventsOfKind({ since: now - DAY_MS }, "card.landed")
    .flatMap((e) => (typeof e.data.card === "string" ? [{ card: e.data.card, at: e.at }] : []));
}

/**
 * The cost inputs of the sessions. A session that starts outside [windowStart, windowEnd) adds
 * nothing, unless it is an EM or TL session (its turns count by their own time) or `wanted`.
 * Other sessions skip the transcript read.
 * `recent` holds the turns of every session that can have used tokens in the window, whatever
 * its role or start: a session that started before the window and was still in use in it has
 * its turns there; any other outside session has null.
 */
export function usageInputs(
  store: Store,
  sessions: readonly SessionRow[],
  windowStart: number,
  windowEnd: number,
  wanted: (r: SessionRow) => boolean = () => false,
): {
  inputs: SessionTurns[];
  turnRowsOf: TurnRow[][];
  recent: (SessionTurns["turns"] | null)[];
} {
  const outside = (r: SessionRow) =>
    !isCoordinationRole(r.role) && (r.started_at < windowStart || r.started_at >= windowEnd);
  const inUse = (r: SessionRow) =>
    r.started_at < windowStart && (r.final_usage_at === null || r.final_usage_at >= windowStart);
  const turnRowsOf = sessions.map((r) =>
    outside(r) && !wanted(r) && !inUse(r) ? [] : store.sessionTurns(r.session_id),
  );
  const inputs = sessions.map((r, i) =>
    outside(r) ? { session: r, turns: [] } : sessionCostInput(r, turnRowsOf[i] ?? []),
  );
  const recent = sessions.map((r, i) => {
    if (!outside(r)) return inputs[i]?.turns ?? null;
    return inUse(r) ? sessionCostInput(r, turnRowsOf[i] ?? []).turns : null;
  });
  return { inputs, turnRowsOf, recent };
}

/** Registers the transcript usage source of the Claude runtime for a cost read. */
export function registerClaudeUsage(env: Readonly<Record<string, string | undefined>>): void {
  registerUsageSource(claudeUsageSource(claudeProjectsDir(env)));
}

/** `devd metrics cards [--json]`: per actor role, the cards created, edited and failed. */
async function actorsCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const flags = parseFlags(
    args,
    { json: { type: "boolean" } },
    z.strictObject({ json: z.boolean().optional() }),
  );
  if (!flags.ok) {
    deps.err(`devd metrics cards: ${flags.error}\n`);
    return EXIT_USAGE;
  }
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  const store = Store.openIn(home, config.value, deps.clock);
  if (!store.ok) {
    deps.err(`devd metrics cards: ${describeStoreError(store.error)}\n`);
    return EXIT_USAGE;
  }
  try {
    const starts = new Map<string, number>();
    for (const r of store.value.listSessions()) {
      if (r.role !== "engineer" || r.card_id === null) continue;
      starts.set(r.card_id, Math.min(starts.get(r.card_id) ?? r.started_at, r.started_at));
    }
    const events = store.value.eventsOfKind(
      "card.created",
      "card.text-rev",
      "pmv.verdict",
      "card.proposed",
    );
    const lines = buildActorReport(events, starts);
    deps.out(
      flags.value.json === true
        ? `${JSON.stringify({ roles: lines }, null, 2)}\n`
        : renderActorReport(lines),
    );
  } finally {
    store.value.close();
  }
  return EXIT_OK;
}

export async function metricsCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  if (args[0] === "cards") return actorsCommand(args.slice(1), deps);
  const flags = parseFlags(
    args,
    {
      since: { type: "string" },
      card: { type: "string" },
      json: { type: "boolean" },
      buckets: { type: "boolean" },
    },
    MetricsFlags,
  );
  if (!flags.ok) {
    deps.err(`devd metrics: ${flags.error}\n`);
    return EXIT_USAGE;
  }
  const opts = flags.value;
  let since: number | undefined;
  if (opts.since !== undefined) {
    const parsed = parseSince(opts.since, deps.clock.now());
    if (parsed === null) {
      deps.err(
        `devd metrics: --since takes HH:MM, YYYY-MM-DD or an ISO date-time, not "${opts.since}"\n`,
      );
      return EXIT_USAGE;
    }
    since = parsed;
  }
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  const store = Store.openIn(home, config.value, deps.clock);
  if (!store.ok) {
    deps.err(`devd metrics: ${describeStoreError(store.error)}\n`);
    return EXIT_USAGE;
  }
  try {
    const cards = store.value.listCards();
    const counted = store.value.countStopsByCard(since);
    const none = { blocks: 0, resumes: 0, owner_prompts: 0 };
    const stops = new Map(cards.map((c) => [c.card_id, counted.get(c.card_id) ?? none]));
    const gateEvents = store.value
      .eventsOfKind(
        "review.call",
        "verify.attempt",
        "pmv.verdict",
        "spec.review",
        "review.verdict",
        "review.finding-waived",
        "review.waiver-rechecked",
      )
      .map((e) => ({ kind: e.kind, data: e.data }));
    const report = buildReport(
      cards,
      {
        ...(since === undefined ? {} : { since }),
        ...(opts.card === undefined ? {} : { card: opts.card }),
      },
      stops,
      gateEvents,
      (id) => store.value.cardBuckets(id),
      {
        now: deps.clock.now(),
        ownerAsks: new Map(
          cards.map((c) => [c.card_id, store.value.countCardOwnerAsks(c.card_id)]),
        ),
        bodies: new Map(
          cards.map((c) => [c.card_id, store.value.latestCardText(c.card_id)?.description ?? ""]),
        ),
      },
    );
    const landings = cards.flatMap((c) => (c.merge_time === null ? [] : [c.merge_time]));
    registerUsageSource(claudeUsageSource(claudeProjectsDir(deps.env)));
    const sessions = store.value.listSessions();
    const now = deps.clock.now();
    // The 24-hour figure may start before the UTC week, so the read starts at the earlier of the two.
    const windowStart = Math.min(since ?? weekStart(now), now - DAY_MS);
    const windowEnd = weekEnd(now);
    // A card's contributions are listed whatever the window; other outside sessions read nothing.
    const reported = new Set(report.cards.map((c) => c.card_id));
    const wanted = (r: (typeof sessions)[number]) => r.card_id !== null && reported.has(r.card_id);
    const { inputs, turnRowsOf, recent } = usageInputs(
      store.value,
      sessions,
      windowStart,
      windowEnd,
      wanted,
    );
    const segments = sessionSegments(
      sessions,
      inputs.map((i) => i.turns),
    );
    const landedEvents = landedCardEvents(store.value, now);
    const usage = buildUsage(
      segments,
      landings,
      config.value.usage?.weekly_limit,
      since,
      now,
      opts.card,
      tokensPerLandedCard(sessionSegments(sessions, recent, true), landedEvents, now),
    );
    const rows = readPriceRows(deps.env, config.value, deps.clock);
    const cost = buildCost(
      inputs,
      store.value.listWakes(),
      datedPricer(rows, config.value),
      landings,
      usage.window.start,
      usage.window.end,
      opts.card,
      tableDate(rows),
    );
    // TL and EM prompts belong to no card; a --card filter asks for that card alone.
    const sessionPrompts = opts.card === undefined ? store.value.countTlEmOwnerPrompts(since) : 0;
    deps.out(
      render(
        report,
        opts.json === true,
        opts.buckets === true,
        usage,
        sessionPrompts,
        cost,
        machineLines(gateEvents, opts.card),
        sessions.flatMap((r, i) => (wanted(r) ? contributionsOf(r, turnRowsOf[i] ?? []) : [])),
      ),
    );
  } finally {
    store.value.close();
  }
  return EXIT_OK;
}
