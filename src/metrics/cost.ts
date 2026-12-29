/**
 * Coordination cost in USD by token type, wake cause, role and landed card. Pure: it reads
 * sessions, their turns, wake rows and prices, nothing else. A turn is never priced by guess:
 * with no price row its cost is null and its tokens count as unpriced.
 */
import { isCoordinationRole } from "./usage.ts";
import type { TurnUsage } from "./usage-source.ts";

/** The model name of an entry that no model produced: it is not a turn. */
const SYNTHETIC_MODEL = "<synthetic>";

/** The model name a report shows for a turn that has none. */
const UNKNOWN_MODEL = "unknown";

interface Price {
  readonly input: number;
  readonly cache_read: number;
  readonly cache_write: number;
  readonly output: number;
}
/** USD per million tokens, by runtime then model. */
export type PriceTable = Readonly<Record<string, Readonly<Record<string, Price>>>>;

/** Prices a turn: its row, and the provider that bills it (for the unpriced list). */
export interface Pricer {
  price(turn: TurnUsage): Price | null;
  provider(turn: TurnUsage): string;
}

function isPricer(x: PriceTable | Pricer): x is Pricer {
  return typeof x.price === "function";
}

/** A pricer over a table by runtime and model, which has no dates. */
function tablePricer(table: PriceTable): Pricer {
  return {
    price: (t) => (t.model === null ? null : (table[t.runtime]?.[t.model] ?? null)),
    provider: (t) => t.runtime,
  };
}

export interface WakeRow {
  readonly id: number;
  readonly time: number;
  readonly session: string;
  readonly cause: string;
}

export interface CostSession {
  readonly session_id: string;
  readonly name: string;
  readonly role: string | null;
  readonly card_id: string | null;
  readonly runtime: string;
  readonly started_at: number;
}

interface CostGroup {
  readonly cost_usd: number | null;
  readonly unpriced_tokens: number;
  readonly incomplete: boolean;
  readonly turns: number;
  readonly tokens: { input: number; cache_read: number; cache_write: number; output: number };
  readonly cost_by_type_usd: {
    input: number;
    cache_read: number;
    cache_write: number;
    output: number;
  };
  readonly cache_read_share: number | null;
}

function sumParts(p: Price | null): number {
  return p === null ? 0 : p.input + p.cache_read + p.cache_write + p.output;
}

function turnCostParts(turn: TurnUsage, prices: Pricer): Price | null {
  const p = turn.model === null ? null : prices.price(turn);
  if (p === null) return null;
  return {
    input: (turn.input * p.input) / 1e6,
    cache_read: (turn.cache_read * p.cache_read) / 1e6,
    cache_write: (turn.cache_write * p.cache_write) / 1e6,
    output: (turn.output * p.output) / 1e6,
  };
}

/** The USD cost of one turn; null when it has no model or no price row. */
export function turnCostUsd(turn: TurnUsage, prices: Pricer): number | null {
  const parts = turnCostParts(turn, prices);
  return parts === null ? null : sumParts(parts);
}

/** Cache-read tokens over input + cache read + cache write; null when that is 0. */
export function cacheReadShare(t: {
  input: number;
  cache_read: number;
  cache_write: number;
}): number | null {
  const d = t.input + t.cache_read + t.cache_write;
  return d === 0 ? null : t.cache_read / d;
}

/** The cause of each turn of one session: the latest wake at or before it (higher id on a tie). */
export function causeOf(at: number | null, wakes: readonly WakeRow[]): string {
  if (at === null) return "undated";
  let best: WakeRow | null = null;
  for (const w of wakes) {
    if (w.time > at) continue;
    if (best === null || w.time > best.time || (w.time === best.time && w.id > best.id)) best = w;
  }
  return best === null ? "start" : best.cause;
}

/** The wake rows of each session: a row belongs to the same-named session that started last at or before it. */
function wakesBySession(
  sessions: readonly CostSession[],
  wakes: readonly WakeRow[],
): Map<string, WakeRow[]> {
  const out = new Map<string, WakeRow[]>();
  for (const w of wakes) {
    let owner: CostSession | null = null;
    for (const s of sessions) {
      if (s.name !== w.session || s.started_at > w.time) continue;
      if (owner === null || s.started_at > owner.started_at) owner = s;
    }
    if (owner === null) continue;
    out.set(owner.session_id, [...(out.get(owner.session_id) ?? []), w]);
  }
  return out;
}

class Acc {
  turns = 0;
  unpriced = 0;
  /** A session in this group has no usage available, so its cost is missing. */
  missing = false;
  priced = 0;
  cost = 0;
  tokens = { input: 0, cache_read: 0, cache_write: 0, output: 0 };
  by = { input: 0, cache_read: 0, cache_write: 0, output: 0 };
  add(turn: TurnUsage, prices: Pricer): void {
    this.turns++;
    this.tokens.input += turn.input;
    this.tokens.cache_read += turn.cache_read;
    this.tokens.cache_write += turn.cache_write;
    this.tokens.output += turn.output;
    const parts = turnCostParts(turn, prices);
    if (parts === null) {
      this.unpriced += turn.input + turn.cache_read + turn.cache_write + turn.output;
      return;
    }
    this.priced++;
    this.by.input += parts.input;
    this.by.cache_read += parts.cache_read;
    this.by.cache_write += parts.cache_write;
    this.by.output += parts.output;
    this.cost += sumParts(parts);
  }
  group(): CostGroup {
    return {
      cost_usd: this.turns > 0 && this.priced === 0 ? null : this.cost,
      unpriced_tokens: this.unpriced,
      incomplete: this.unpriced > 0 || this.missing,
      turns: this.turns,
      tokens: { ...this.tokens },
      cost_by_type_usd: { ...this.by },
      cache_read_share: cacheReadShare(this.tokens),
    };
  }
}

export interface SessionTurns {
  readonly session: CostSession;
  /** Null: the session's usage is unavailable; `reason` says why. */
  readonly turns: readonly TurnUsage[] | null;
  readonly reason?: string;
}

export interface CostReport {
  readonly by_cause: Record<string, CostGroup>;
  readonly by_role: Record<string, CostGroup>;
  /** Each role's groups by the model of the turn; a turn with no model is under `unknown`. */
  readonly by_role_model: Record<string, Record<string, CostGroup>>;
  /** The turns that have no model name. */
  readonly unknown_turns: number;
  /** The date of the price table the costs are computed with; null when none is given. */
  readonly price_table_date: string | null;
  readonly direct_by_card: Record<string, CostGroup>;
  readonly coordination: CostGroup;
  readonly coordination_per_landed_card_usd: number | null;
  /** True when the per-card figure leaves out unpriced coordination tokens. */
  readonly coordination_per_landed_card_incomplete: boolean;
  readonly total: CostGroup;
  readonly unpriced_tokens: number;
  readonly unpriced_sessions: string[];
  /** The turns with no price row, by provider and model, with their token totals. */
  readonly unpriced_models: readonly UnpricedModel[];
}

interface UnpricedModel {
  readonly provider: string;
  readonly model: string;
  readonly turns: number;
  readonly tokens: number;
}

function groups(m: Map<string, Acc>): Record<string, CostGroup> {
  return Object.fromEntries(
    [...m].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, v.group()]),
  );
}

function accOf(m: Map<string, Acc>, key: string): Acc {
  let a = m.get(key);
  if (a === undefined) {
    a = new Acc();
    m.set(key, a);
  }
  return a;
}

class Book {
  readonly byCause = new Map<string, Acc>();
  readonly byRole = new Map<string, Acc>();
  readonly byRoleModel = new Map<string, Map<string, Acc>>();
  unknownTurns = 0;
  readonly byCard = new Map<string, Acc>();
  readonly coordination = new Acc();
  readonly total = new Acc();
  readonly unpricedSessions: string[] = [];
  readonly unpricedModels = new Map<
    string,
    { -readonly [K in keyof UnpricedModel]: UnpricedModel[K] }
  >();
  /** Marks the groups a session with unavailable usage would have fed as incomplete. */
  addMissing(session: CostSession): void {
    for (const acc of [
      accOf(this.byRole, session.role ?? "none"),
      this.total,
      ...(session.card_id === null ? [] : [accOf(this.byCard, session.card_id)]),
      ...(session.card_id === null &&
      (session.role === "em" || session.role === "operator" || session.role === "tl")
        ? [this.coordination]
        : []),
    ])
      acc.missing = true;
  }
  /** Counts a turn with no price row under its provider and model. */
  private noteUnpriced(t: TurnUsage, prices: Pricer): void {
    if (turnCostParts(t, prices) !== null) return;
    const provider = prices.provider(t);
    const model = t.model ?? UNKNOWN_MODEL;
    const key = `${provider}/${model}`;
    const u = this.unpricedModels.get(key) ?? { provider, model, turns: 0, tokens: 0 };
    u.turns++;
    u.tokens += t.input + t.cache_read + t.cache_write + t.output;
    this.unpricedModels.set(key, u);
  }
  addSession(
    session: CostSession,
    turns: readonly TurnUsage[],
    mine: readonly WakeRow[],
    prices: Pricer,
  ): void {
    const role = session.role ?? "none";
    for (const t of turns) {
      if (t.model === SYNTHETIC_MODEL) continue;
      if (t.model === null) this.unknownTurns++;
      this.noteUnpriced(t, prices);
      let models = this.byRoleModel.get(role);
      if (models === undefined) {
        models = new Map<string, Acc>();
        this.byRoleModel.set(role, models);
      }
      accOf(models, t.model ?? UNKNOWN_MODEL).add(t, prices);
      accOf(this.byCause, causeOf(t.at, mine)).add(t, prices);
      accOf(this.byRole, role).add(t, prices);
      this.total.add(t, prices);
      if (session.card_id !== null) accOf(this.byCard, session.card_id).add(t, prices);
      else if (session.role === "em" || session.role === "operator" || session.role === "tl")
        this.coordination.add(t, prices);
    }
  }
}

/**
 * Cost of the sessions that start in [start, end); a session is counted whole in the week it
 * started. An EM or TL session is the exception: only its turns inside [start, end) count. `landings` are card merge times.
 */
export function buildCost(
  inputs: readonly SessionTurns[],
  wakes: readonly WakeRow[],
  priceSource: PriceTable | Pricer,
  landings: readonly number[],
  start: number,
  end: number,
  card?: string,
  priceTableDate?: string,
): CostReport {
  const startsIn = (t: number) => t >= start && t < end;
  // An EM or TL session lives for days: its turns count by their own time, not its start.
  const windowed = inputs.flatMap((i): SessionTurns[] => {
    if (isCoordinationRole(i.session.role) && i.turns !== null)
      return [
        {
          ...i,
          turns: i.turns.filter((t) => startsIn(t.at ?? i.session.started_at)),
        },
      ];
    return startsIn(i.session.started_at) ? [i] : [];
  });
  const owned = wakesBySession(
    inputs.map((i) => i.session),
    wakes,
  );
  const prices = isPricer(priceSource) ? priceSource : tablePricer(priceSource);
  const book = new Book();
  for (const { session, turns, reason } of windowed) {
    if (turns === null) {
      book.unpricedSessions.push(
        `${session.name}: unpriced: ${reason ?? `no usage source for ${session.runtime}`}`,
      );
      book.addMissing(session);
      continue;
    }
    book.addSession(session, turns, owned.get(session.session_id) ?? [], prices);
  }
  const { byCause, byRole, byRoleModel, byCard, coordination, total, unpricedSessions } = book;
  const n = landings.filter((t) => t >= start && t < end).length;
  const coord = coordination.group();
  const direct = groups(byCard);
  const shown =
    card === undefined
      ? direct
      : Object.fromEntries(Object.entries(direct).filter(([id]) => id === card));
  return {
    by_cause: groups(byCause),
    by_role: groups(byRole),
    by_role_model: Object.fromEntries(
      [...byRoleModel].sort(([a], [b]) => (a < b ? -1 : 1)).map(([role, m]) => [role, groups(m)]),
    ),
    unknown_turns: book.unknownTurns,
    price_table_date: priceTableDate ?? null,
    direct_by_card: shown,
    coordination: coord,
    coordination_per_landed_card_usd:
      n === 0 || coord.cost_usd === null ? null : coord.cost_usd / n,
    coordination_per_landed_card_incomplete: coord.incomplete,
    total: total.group(),
    unpriced_tokens: [...byCause.values()].reduce((s, a) => s + a.unpriced, 0),
    unpriced_sessions: unpricedSessions,
    unpriced_models: [...book.unpricedModels.values()].sort((a, b) =>
      `${a.provider}/${a.model}` < `${b.provider}/${b.model}` ? -1 : 1,
    ),
  };
}

function perLanded(r: CostReport): string {
  if (r.coordination_per_landed_card_usd !== null)
    return `${r.coordination_per_landed_card_incomplete ? ">= " : ""}$${r.coordination_per_landed_card_usd.toFixed(4)}`;
  return r.coordination.cost_usd === null && r.coordination.turns > 0
    ? "null (coordination is unpriced)"
    : "null (no card landed in the window)";
}

/** One text line per group: `>=` marks a group with unpriced tokens. */
export function costLines(report: CostReport): string[] {
  const money = (g: CostGroup) =>
    g.cost_usd === null ? "unpriced" : `${g.incomplete ? ">= " : ""}$${g.cost_usd.toFixed(4)}`;
  const share = (g: CostGroup) =>
    g.cache_read_share === null ? "no data" : `${(g.cache_read_share * 100).toFixed(1)} %`;
  const row = (kind: string, label: string, g: CostGroup) =>
    `cost ${kind} ${label}: ${money(g)}  ${g.turns} turns  input $${g.cost_by_type_usd.input.toFixed(4)}` +
    `  cache read $${g.cost_by_type_usd.cache_read.toFixed(4)}  cache write $${g.cost_by_type_usd.cache_write.toFixed(4)}` +
    `  output $${g.cost_by_type_usd.output.toFixed(4)}  cache-read share ${share(g)}` +
    (g.unpriced_tokens > 0 ? `  unpriced ${g.unpriced_tokens} tokens` : "");
  return [
    ...Object.entries(report.by_cause).map(([k, g]) => row("cause", k, g)),
    ...Object.entries(report.by_role).map(([k, g]) => row("role", k, g)),
    ...Object.entries(report.by_role_model).flatMap(([role, models]) =>
      Object.entries(models).map(([model, g]) => row("role-model", `${role}/${model}`, g)),
    ),
    ...Object.entries(report.direct_by_card).map(([k, g]) => row("card", k, g)),
    row("coordination", "all", report.coordination),
    `cost coordination per landed card: ${perLanded(report)}`,
    row("total", "all", report.total),
    `cost unknown turns: ${report.unknown_turns}`,
    `cost unpriced tokens: ${report.unpriced_tokens}`,
    `cost price table date: ${report.price_table_date ?? "none"}`,
    ...report.unpriced_sessions.map((s) => `cost ${s}`),
    ...report.unpriced_models.map(
      (u) => `cost unpriced model ${u.provider}/${u.model}: ${u.turns} turns  ${u.tokens} tokens`,
    ),
    ...(report.unpriced_models.length === 0
      ? []
      : [
          `cost add prices for: ${report.unpriced_models.map((u) => `${u.provider}/${u.model}`).join(", ")} (run devd prices update)`,
        ]),
  ];
}
