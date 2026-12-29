/**
 * The delivery report of landed cards: minutes from the first Engineer start to the landing,
 * cost in USD, and owner touches. Pure: it reads rows, events and priced turns, nothing else.
 */

import { join } from "node:path";
import { z } from "zod";
import { describeConfigError, devdHome, loadConfig } from "../core/config.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { type Pricer, type SessionTurns, turnCostUsd } from "../metrics/cost.ts";
import { datedPricer, readPriceRows } from "../metrics/prices.ts";
import { parseFlags } from "./args.ts";
import { type CliDeps, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { parseSince, registerClaudeUsage, sessionCostInput } from "./metrics.ts";

const MINUTE_MS = 60_000;
const CARD_ID = /\b[A-Z][A-Z0-9]*-\d+\b/g;

interface LandedEvent {
  readonly at: number;
  readonly kind: string;
  readonly data: Readonly<Record<string, unknown>>;
}

interface LandedSession {
  readonly session_id: string;
  readonly role: string | null;
  readonly card_id: string | null;
  readonly started_at: number;
}

interface LandedInput {
  readonly events: readonly LandedEvent[];
  readonly sessions: readonly LandedSession[];
  /** The cost input of each session. */
  readonly costs: readonly SessionTurns[];
  /** The text of each message from the owner. */
  readonly ownerMessages: readonly string[];
  readonly pricer: Pricer;
  readonly since?: number | undefined;
  readonly prefix?: string | undefined;
}

interface LandedCard {
  readonly card: string;
  readonly minutes: number | null;
  /** null when a session of the card is unpriced. */
  readonly cost_usd: number | null;
  readonly unpriced_sessions: string[];
  readonly touches: number;
  readonly owner_messages: number;
  readonly session_prompts: number;
}

interface Percentiles {
  readonly p50: number | null;
  readonly p90: number | null;
  readonly p99: number | null;
}

interface LandedReport {
  readonly cards: LandedCard[];
  readonly percentiles: {
    readonly minutes: Percentiles;
    readonly cost_usd: Percentiles;
    readonly touches: Percentiles;
  };
  /** Owner messages that name several cards or none. */
  readonly unattributed_messages: number;
}

/** Nearest-rank percentile of the values; null when there are none. */
function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1] ?? null;
}

function spread(values: readonly number[]): Percentiles {
  return { p50: percentile(values, 50), p90: percentile(values, 90), p99: percentile(values, 99) };
}

function landings(input: LandedInput): [string, number][] {
  const landedAt = new Map<string, number>();
  for (const e of input.events) {
    if (e.kind !== "card.landed" || typeof e.data.card !== "string") continue;
    const first = landedAt.get(e.data.card);
    if (first === undefined || e.at < first) landedAt.set(e.data.card, e.at);
  }
  const inScope = (card: string, at: number) =>
    (input.prefix === undefined || card.startsWith(input.prefix)) && at >= (input.since ?? 0);
  return [...landedAt.entries()]
    .filter(([card, at]) => inScope(card, at))
    .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
}

function bump(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

/** Owner messages by the one card each names; a message naming several cards or none is counted apart. */
function attributeMessages(texts: readonly string[]): {
  byCard: Map<string, number>;
  unattributed: number;
} {
  const byCard = new Map<string, number>();
  let unattributed = 0;
  for (const text of texts) {
    const named = [...new Set(text.match(CARD_ID) ?? [])];
    const [only] = named;
    if (named.length === 1 && only !== undefined) bump(byCard, only);
    else unattributed += 1;
  }
  return { byCard, unattributed };
}

/** The cost of a card's sessions; null when one of them is unpriced, with the ids of those. */
function cardCost(
  card: string,
  costs: readonly SessionTurns[],
  pricer: Pricer,
): { cost: number | null; unpriced: string[] } {
  let total = 0;
  const unpriced: string[] = [];
  for (const c of costs) {
    if (c.session.card_id !== card) continue;
    const usds = (c.turns ?? []).map((t) => turnCostUsd(t, pricer));
    const sum = usds.reduce<number>((n, u) => n + (u ?? 0), 0);
    if (c.turns === null || usds.includes(null)) unpriced.push(c.session.session_id);
    else total += sum;
  }
  return { cost: unpriced.length > 0 ? null : total, unpriced };
}

function buildLandedReport(input: LandedInput): LandedReport {
  const { byCard, unattributed } = attributeMessages(input.ownerMessages);
  const prompts = new Map<string, number>();
  for (const e of input.events)
    if (e.kind === "session.owner-prompt" && typeof e.data.card === "string")
      bump(prompts, e.data.card);

  const cards = landings(input).map(([card, at]): LandedCard => {
    const starts = input.sessions
      .filter((s) => s.role === "engineer" && s.card_id === card)
      .map((s) => s.started_at);
    const { cost, unpriced } = cardCost(card, input.costs, input.pricer);
    const owner = byCard.get(card) ?? 0;
    const session = prompts.get(card) ?? 0;
    return {
      card,
      minutes: starts.length === 0 ? null : (at - Math.min(...starts)) / MINUTE_MS,
      cost_usd: cost,
      unpriced_sessions: unpriced,
      touches: owner + session,
      owner_messages: owner,
      session_prompts: session,
    };
  });
  const present = (xs: readonly (number | null)[]) => xs.filter((x): x is number => x !== null);
  return {
    cards,
    percentiles: {
      minutes: spread(present(cards.map((c) => c.minutes))),
      cost_usd: spread(present(cards.map((c) => c.cost_usd))),
      touches: spread(cards.map((c) => c.touches)),
    },
    unattributed_messages: unattributed,
  };
}

const usd = (v: number | null) => (v === null ? "unpriced" : v.toFixed(2));
const mins = (v: number | null) => (v === null ? "none" : String(Math.round(v * 10) / 10));
const num = (v: number | null, f: (x: number) => string) => (v === null ? "none" : f(v));

function percentLine(name: string, r: LandedReport, key: keyof Percentiles): string {
  const p = r.percentiles;
  const fixed = (x: number) => x.toFixed(2);
  return `${name} minutes ${num(p.minutes[key], mins)} usd ${num(p.cost_usd[key], fixed)} touches ${num(p.touches[key], String)}`;
}

function renderLandedReport(r: LandedReport): string {
  const lines = r.cards.map(
    (c) =>
      `${c.card} minutes ${mins(c.minutes)} usd ${usd(c.cost_usd)} touches ${c.touches}${
        c.unpriced_sessions.length === 0
          ? ""
          : ` (unpriced sessions: ${c.unpriced_sessions.join(", ")})`
      }`,
  );
  lines.push(
    percentLine("P50", r, "p50"),
    percentLine("P90", r, "p90"),
    percentLine("P99", r, "p99"),
  );
  lines.push(`unattributed owner messages: ${r.unattributed_messages}`);
  return `${lines.join("\n")}\n`;
}

const LandedFlags = z.strictObject({
  since: z.string().optional(),
  prefix: z.string().optional(),
  json: z.boolean().optional(),
});

/** `devd metrics cards landed [--since <time>] [--prefix <text>] [--json]`. */
export function metricsLandedCommand(args: readonly string[], deps: CliDeps): number {
  const flags = parseFlags(
    args,
    { since: { type: "string" }, prefix: { type: "string" }, json: { type: "boolean" } },
    LandedFlags,
  );
  if (!flags.ok) {
    deps.err(`devd metrics cards landed: ${flags.error}\n`);
    return EXIT_USAGE;
  }
  let since: number | undefined;
  if (flags.value.since !== undefined) {
    const parsed = parseSince(flags.value.since, deps.clock.now());
    if (parsed === null) {
      deps.err(
        `devd metrics cards landed: --since takes HH:MM, YYYY-MM-DD or an ISO date-time, not "${flags.value.since}"\n`,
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
    deps.err(`devd metrics cards landed: ${describeStoreError(store.error)}\n`);
    return EXIT_USAGE;
  }
  try {
    registerClaudeUsage(deps.env);
    const sessions = store.value.listSessions();
    const report = buildLandedReport({
      events: store.value.eventsOfKind("card.landed", "session.owner-prompt"),
      sessions,
      costs: sessions.map((r) => sessionCostInput(r, store.value.sessionTurns(r.session_id))),
      ownerMessages: store.value
        .messagesOf(["owner"])
        .filter((m) => m.from_addr === "owner")
        .map((m) => m.text),
      pricer: datedPricer(readPriceRows(deps.env, config.value, deps.clock), config.value),
      since,
      prefix: flags.value.prefix,
    });
    deps.out(
      flags.value.json === true
        ? `${JSON.stringify(report, null, 2)}\n`
        : renderLandedReport(report),
    );
  } finally {
    store.value.close();
  }
  return EXIT_OK;
}
