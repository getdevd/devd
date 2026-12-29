/** Reads the spend of the store: its sessions, turn log, progress events and the price table. */
import type { Config } from "../core/config.ts";
import type { Store } from "../core/store.ts";
import { datedPricer, readPriceRows } from "./prices.ts";
import { buildSpend, progressTimes, type SpendReport, type SpendSession } from "./spend.ts";

const DAY_MS = 86_400_000;

/** The events that show a card moved on: a gate outcome, a landing or a move. */
const PROGRESS_KINDS = [
  "verify.attempt",
  "review.call",
  "review.verdict",
  "pmv.verdict",
  "card.landed",
  "card.finished",
  "card.moved",
];

/** The start of the UTC day of `ms`. */
export const utcDayStart = (ms: number): number => Math.floor(ms / DAY_MS) * DAY_MS;

export interface SpendRead {
  readonly sessions: readonly SpendSession[];
  readonly report: SpendReport;
  readonly progress: ReadonlyMap<string, number>;
}

/** The spend of the turns at or after `from`, priced by the price table in force. */
export function readSpend(
  store: Store,
  config: Config,
  env: Readonly<Record<string, string | undefined>>,
  now: number,
  from: number,
): SpendRead {
  const sessions = store.listSessions();
  const times = new Map<string, number>();
  for (const e of store.eventsOfKind({ since: now - 30 * DAY_MS }, ...PROGRESS_KINDS)) {
    const card = e.data.card;
    if (typeof card === "string") times.set(card, Math.max(times.get(card) ?? 0, e.at));
  }
  const progress = progressTimes(sessions, times);
  const pricer = datedPricer(readPriceRows(env, config, { now: () => now }), config);
  const turns = store.turnDays(from).map((t) => ({
    session_id: t.session_id,
    runtime: t.tool ?? "claude",
    model: t.model,
    at: t.at,
    input: t.input_tokens,
    cache_read: t.cache_read_tokens,
    cache_write: t.cache_creation_tokens,
    output: t.output_tokens,
  }));
  return { sessions, report: buildSpend(sessions, turns, pricer, now, progress), progress };
}
