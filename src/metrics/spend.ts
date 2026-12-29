/**
 * What each card costs, from the turn log and the price table. Pure: it reads session rows,
 * their turns and a pricer, and writes nothing. A turn with no price row adds no money and is
 * counted as unpriced tokens, never priced by guess.
 */
import { type Pricer, turnCostUsd } from "./cost.ts";
import type { TurnUsage } from "./usage-source.ts";

const HOUR_MS = 3_600_000;
const UNKNOWN_MODEL = "unknown";
const SYNTHETIC_MODEL = "<synthetic>";

/** The part of a session row the spend view reads. */
export interface SpendSession {
  readonly session_id: string;
  readonly role: string;
  readonly card_id: string | null;
  readonly started_at: number;
}

/** A turn, or the sum of the turns of one UTC day, with the session it belongs to. */
export interface SpendTurn extends TurnUsage {
  readonly session_id: string;
}

interface SpendLine {
  /** Null for a session that holds no card (EM, TL). */
  readonly card: string | null;
  readonly role: string;
  /** The model with most tokens in the line, priced or not. */
  readonly model: string;
  readonly usd: number;
  readonly unpriced_tokens: number;
  /** Hours since the card last made progress; null when there is no time to count from. */
  readonly hours_since_progress: number | null;
}

export interface SpendReport {
  /** Highest cost first; ties by card, then role. */
  readonly lines: readonly SpendLine[];
  /** The sum of the priced lines. */
  readonly total_usd: number;
  /** Unpriced tokens by `<provider>/<model>`; a turn with no model counts as `<provider>/none`. */
  readonly unpriced_by_model: ReadonlyMap<string, number>;
  /** Cost by card over every role, for the lines that name a card. */
  readonly by_card: ReadonlyMap<string, number>;
}

/** The time each card last made progress: its newest progress event, else its first session start. */
export function progressTimes(
  sessions: readonly SpendSession[],
  eventTimes: ReadonlyMap<string, number>,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const s of sessions) {
    if (s.card_id === null) continue;
    out.set(s.card_id, Math.min(out.get(s.card_id) ?? s.started_at, s.started_at));
  }
  for (const [card, at] of eventTimes) {
    const start = out.get(card);
    if (start !== undefined) out.set(card, Math.max(start, at));
  }
  return out;
}

class Group {
  usd = 0;
  unpriced = 0;
  newestTurn: number | null = null;
  readonly byModel = new Map<string, number>();
  readonly unpricedByModel: Map<string, number>;
  readonly card: string | null;
  readonly role: string;
  constructor(card: string | null, role: string, unpricedByModel: Map<string, number>) {
    this.card = card;
    this.role = role;
    this.unpricedByModel = unpricedByModel;
  }
  add(t: TurnUsage, prices: Pricer): void {
    if (t.at !== null) this.newestTurn = Math.max(this.newestTurn ?? t.at, t.at);
    const tokens = t.input + t.cache_read + t.cache_write + t.output;
    const model = t.model ?? UNKNOWN_MODEL;
    this.byModel.set(model, (this.byModel.get(model) ?? 0) + tokens);
    const usd = turnCostUsd(t, prices);
    if (usd === null) {
      this.unpriced += tokens;
      const key = `${prices.provider(t)}/${t.model ?? "none"}`;
      this.unpricedByModel.set(key, (this.unpricedByModel.get(key) ?? 0) + tokens);
      return;
    }
    this.usd += usd;
  }
  line(progress: ReadonlyMap<string, number>, now: number): SpendLine {
    const since = this.card === null ? this.newestTurn : (progress.get(this.card) ?? null);
    const models = [...this.byModel].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    return {
      card: this.card,
      role: this.role,
      model: models[0]?.[0] ?? UNKNOWN_MODEL,
      usd: this.usd,
      unpriced_tokens: this.unpriced,
      hours_since_progress: since === null ? null : Math.max(0, now - since) / HOUR_MS,
    };
  }
}

/**
 * Prices the turns it is given, one line per card and role. `progress` is the time each
 * card last made progress (see `progressTimes`); a line with no card counts from its newest turn.
 */
export function buildSpend(
  sessions: readonly SpendSession[],
  turns: readonly SpendTurn[],
  prices: Pricer,
  now: number,
  progress: ReadonlyMap<string, number>,
): SpendReport {
  const owner = new Map(sessions.map((s) => [s.session_id, s]));
  const groups = new Map<string, Group>();
  const unpriced_by_model = new Map<string, number>();
  for (const t of turns) {
    const s = owner.get(t.session_id);
    if (s === undefined || t.model === SYNTHETIC_MODEL) continue;
    const key = `${s.card_id ?? ""}\n${s.role}`;
    const g = groups.get(key) ?? new Group(s.card_id, s.role, unpriced_by_model);
    groups.set(key, g);
    g.add(t, prices);
  }
  const lines = [...groups.values()].map((g) => g.line(progress, now));
  lines.sort(
    (a, b) =>
      b.usd - a.usd || (a.card ?? "").localeCompare(b.card ?? "") || a.role.localeCompare(b.role),
  );
  const by_card = new Map<string, number>();
  for (const l of lines)
    if (l.card !== null) by_card.set(l.card, (by_card.get(l.card) ?? 0) + l.usd);
  return { lines, total_usd: lines.reduce((n, l) => n + l.usd, 0), unpriced_by_model, by_card };
}

const money = (n: number) => `$${n.toFixed(2)}`;

/** One text line per group, then the total. */
export function spendLines(report: SpendReport): string[] {
  const rows = report.lines.map((l) => {
    const h = l.hours_since_progress === null ? "n/a" : `${l.hours_since_progress.toFixed(1)} h`;
    const un = l.unpriced_tokens > 0 ? `  unpriced ${l.unpriced_tokens} tokens` : "";
    return `${l.card ?? "-"}  ${l.role}  ${l.model}  ${money(l.usd)}  ${h} since progress${un}`;
  });
  return [...rows, `total  ${money(report.total_usd)}`];
}
