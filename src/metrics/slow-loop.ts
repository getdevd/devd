/**
 * The measures of the slow loop: nine numbers over the 24 hours that end at `end`, each with a
 * threshold. `slowLoopMeasures` is pure: plain rows in, plain numbers out, no clock and no model.
 * A measure whose base holds fewer than `MIN_BASE` items is not judged.
 */
import type { Store } from "../core/store.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** The days of card tokens whose median is the baseline of measure 2. */
const MEDIAN_DAYS = 28;
/** A measure with fewer items than this in its base is not judged. */
export const MIN_BASE = 20;
/** An Engineer turn with more tokens of context than this counts as large. */
const BIG_CONTEXT = 150_000;
/** An ask that the next role sends on within this long counts as relayed. */
const RELAY_MS = 30 * 60_000;
/** The most evidence ids one measure keeps. */
const MAX_EVIDENCE = 20;
/** The roles in rank order, lowest first. */
type Role = "engineer" | "tl" | "em" | "owner";
const RANKS: readonly Role[] = ["engineer", "tl", "em", "owner"];
const STANDING: readonly string[] = ["em", "tl", "operator"];

export type SlowMessage = {
  readonly id: number;
  readonly at: number;
  readonly from: string;
  readonly to: string;
  readonly type: "message" | "ask";
  readonly reply_to: number | null;
  readonly card: string | null;
  readonly klass: string | null;
};

/** Everything `slowLoopMeasures` reads. It is plain data, so a fixture can hold it as JSON. */
export type SlowLoopInput = {
  /** Messages of the window and of the days before it (the parent of an answer may be older). */
  readonly messages: readonly (SlowMessage & { readonly acked_at: number | null })[];
  readonly sessions: readonly {
    readonly session_id: string;
    readonly name: string;
    readonly role: string;
    readonly card_id: string | null;
    readonly project: string | null;
  }[];
  /** The counted model turns of the last 28 days. */
  readonly turns: readonly {
    readonly session_id: string;
    readonly at: number;
    readonly input: number;
    readonly cache_read: number;
    readonly cache_write: number;
    readonly output: number;
  }[];
  /** The starts of TL turns, with the cause of each. */
  readonly wakes: readonly {
    readonly at: number;
    readonly session: string;
    readonly cause: string;
  }[];
};

/** One threshold: its config key, its direction and its default. */
export type SlowThreshold = {
  readonly key: string;
  /** `upper`: breached above the limit. `lower`: breached below it. */
  readonly dir: "upper" | "lower";
  readonly default: number;
};

export const SLOW_LOOP_THRESHOLDS: readonly SlowThreshold[] = [
  { key: "role_tokens", dir: "upper", default: 15 },
  { key: "card_tokens", dir: "upper", default: 3 },
  { key: "engineer_context", dir: "upper", default: 10 },
  { key: "tl_pending", dir: "upper", default: 150 },
  { key: "ask_share", dir: "lower", default: 50 },
  { key: "relayed", dir: "upper", default: 30 },
  { key: "chains", dir: "upper", default: 5 },
  { key: "none_turns", dir: "upper", default: 10 },
  { key: "owner_decisions", dir: "lower", default: 50 },
];

type SlowMeasure = {
  readonly key: string;
  readonly name: string;
  readonly unit: string;
  /** The value, or `not judged` when the base holds fewer than `MIN_BASE` items. */
  readonly value: number | "not judged";
  readonly base: number;
  /** The parts of the value that the measure names (per role, per card, the answered share). */
  readonly detail: Readonly<Record<string, unknown>>;
  /** Up to 20 ids of the rows the measure counted (messages, sessions or cards). */
  readonly evidence: readonly string[];
};

export type SlowLoop = { readonly end: string; readonly measures: readonly SlowMeasure[] };

/** A measure over its threshold. */
export type Breach = {
  readonly measure: SlowMeasure;
  readonly value: number;
  readonly threshold: number;
  /** The ids that show the breach: for card tokens, the cards over the effective threshold. */
  readonly evidence: readonly string[];
};

/** The evidence of a breach: the cards over the limit that is in force, else the measure's own. */
function breachEvidence(m: SlowMeasure, limit: number): readonly string[] {
  if (m.key !== "card_tokens") return m.evidence;
  const cards = Array.isArray(m.detail.cards) ? m.detail.cards : [];
  return cards.flatMap((x) =>
    typeof x === "object" &&
    x !== null &&
    "card" in x &&
    "ratio" in x &&
    typeof x.card === "string" &&
    typeof x.ratio === "number" &&
    x.ratio > limit
      ? [x.card]
      : [],
  );
}

const round = (n: number, places = 2): number => Math.round(n * 10 ** places) / 10 ** places;
const pct = (part: number, whole: number): number =>
  whole === 0 ? 0 : round((part / whole) * 100);

/** The role of an address; null for devd's own senders (`poll`, `devd`, `tick`, `hook`). */
function roleOf(addr: string): Role | null {
  const bare = addr.startsWith("auto:") ? addr.slice(5) : addr;
  if (bare === "owner" || bare === "em") return bare;
  if (bare.startsWith("tl:")) return "tl";
  if (bare.startsWith("eng:")) return "engineer";
  return null;
}
const rank = (role: Role): number => RANKS.indexOf(role);

const SESSION_ROLES: Readonly<Record<string, Role>> = { tl: "tl", engineer: "engineer", em: "em" };

function medianOf(values: readonly number[]): number {
  const v = [...values].sort((a, b) => a - b);
  const mid = v.length >> 1;
  return v.length % 2 === 1 ? (v[mid] ?? 0) : ((v[mid - 1] ?? 0) + (v[mid] ?? 0)) / 2;
}

const evidenceOf = (ids: Iterable<string | number>): string[] =>
  [...ids].slice(0, MAX_EVIDENCE).map(String);

function judged(
  m: Omit<SlowMeasure, "value" | "evidence"> & {
    value: number;
    evidence: Iterable<string | number>;
  },
): SlowMeasure {
  return {
    ...m,
    value: m.base < MIN_BASE ? "not judged" : m.value,
    evidence: evidenceOf(m.evidence),
  };
}

const total = (t: { input: number; cache_read: number; cache_write: number; output: number }) =>
  t.input + t.cache_read + t.cache_write + t.output;

/** What every measure reads: the rows of the window, and the lookups over them. */
type Ctx = {
  readonly input: SlowLoopInput;
  readonly end: number;
  readonly inWindow: (at: number) => boolean;
  readonly sessions: ReadonlyMap<string, SlowLoopInput["sessions"][number]>;
  readonly byId: ReadonlyMap<number, SlowMessage>;
  /** The messages of the window. */
  readonly msgs: readonly SlowMessage[];
  readonly turns: SlowLoopInput["turns"];
  readonly turnsIn: SlowLoopInput["turns"];
  /** The asks of the window. */
  readonly asks: readonly SlowMessage[];
  /** The messages of the window stored for a model session (an Engineer, a TL or the EM). */
  readonly forModel: readonly SlowMessage[];
  /** The role of an address: by its shape, or by the session whose id it is. */
  readonly role: (addr: string) => Role | null;
  /** The address of a party: a session named by its id becomes its name, such as `tl:<project>`. */
  readonly holder: (addr: string) => string;
};

/** (1) Tokens per role, and the largest share of a standing role. */
function roleTokens(c: Ctx): SlowMeasure {
  const roleTotal = new Map<string, number>();
  const perSession = new Map<string, Map<string, number>>();
  for (const t of c.turnsIn) {
    const role = c.sessions.get(t.session_id)?.role ?? "unknown";
    roleTotal.set(role, (roleTotal.get(role) ?? 0) + total(t));
    const per = perSession.get(role) ?? new Map<string, number>();
    per.set(t.session_id, (per.get(t.session_id) ?? 0) + total(t));
    perSession.set(role, per);
  }
  const all = [...roleTotal.values()].reduce((a, b) => a + b, 0);
  const top = [...roleTotal]
    .filter(([role]) => STANDING.includes(role))
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  return judged({
    key: "role_tokens",
    name: "tokens per role: the largest share of a standing role",
    unit: "%",
    value: top === undefined ? 0 : pct(top[1], all),
    base: c.turnsIn.length,
    detail: {
      tokens: Object.fromEntries(roleTotal),
      share: Object.fromEntries([...roleTotal].map(([role, n]) => [role, pct(n, all)])),
    },
    evidence: [...(perSession.get(top?.[0] ?? "") ?? [])]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([id]) => id),
  });
}

/** (2) Tokens per card, against 3 times the median card-day of the 28 days. */
function cardTokens(c: Ctx): SlowMeasure {
  const cardDay = new Map<string, number>();
  const cardToday = new Map<string, number>();
  for (const t of c.turns) {
    const card = c.sessions.get(t.session_id)?.card_id ?? null;
    if (card === null || t.at <= c.end - MEDIAN_DAYS * DAY) continue;
    const key = `${card}\n${Math.floor((c.end - t.at) / DAY)}`;
    cardDay.set(key, (cardDay.get(key) ?? 0) + total(t));
    if (c.inWindow(t.at)) cardToday.set(card, (cardToday.get(card) ?? 0) + total(t));
  }
  const median = medianOf([...cardDay.values()]);
  const ratios = [...cardToday]
    .map(([card, n]) => ({ card, n, ratio: median === 0 ? 0 : n / median }))
    .sort((a, b) => b.ratio - a.ratio || a.card.localeCompare(b.card));
  return judged({
    key: "card_tokens",
    name: "tokens per card: the largest multiple of the 28-day median card-day",
    unit: "x",
    value: round(ratios[0]?.ratio ?? 0),
    base: cardDay.size,
    detail: {
      median_card_day: median,
      cards: ratios
        .slice(0, MAX_EVIDENCE)
        .map((r) => ({ card: r.card, tokens: r.n, ratio: round(r.ratio) })),
    },
    evidence: ratios.map((r) => r.card),
  });
}

/** (3) The share of Engineer turns with more than 150,000 tokens of context. */
function engineerContext(c: Ctx): SlowMeasure {
  const turns = c.turnsIn.filter((t) => c.sessions.get(t.session_id)?.role === "engineer");
  const big = turns.filter((t) => t.input + t.cache_read + t.cache_write > BIG_CONTEXT);
  return judged({
    key: "engineer_context",
    name: "Engineer turns with more than 150,000 tokens of context",
    unit: "%",
    value: pct(big.length, turns.length),
    base: turns.length,
    detail: { big: big.length, turns: turns.length },
    evidence: new Set(big.map((t) => t.session_id)),
  });
}

/** (4) Messages stored for a model session per role; the value is the most for one TL. */
function tlPending(c: Ctx): SlowMeasure {
  const perRole: Record<string, number> = {};
  const perTl = new Map<string, number>();
  for (const m of c.forModel) {
    const role = c.role(m.to) ?? "other";
    perRole[role] = (perRole[role] ?? 0) + 1;
    if (role === "tl") perTl.set(c.holder(m.to), (perTl.get(c.holder(m.to)) ?? 0) + 1);
  }
  const busiest = [...perTl].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  return judged({
    key: "tl_pending",
    name: "messages stored for a model session: the most for one team lead",
    unit: "messages",
    value: busiest?.[1] ?? 0,
    base: c.forModel.length,
    detail: { per_role: perRole, busiest_tl: busiest?.[0] ?? null },
    evidence: c.forModel.filter((m) => c.holder(m.to) === busiest?.[0]).map((m) => m.id),
  });
}

/** (5) The share of those that are asks, answers to an ask, or orders from the same rank or above. */
function askShare(c: Ctx): SlowMeasure {
  const isAnswer = (m: SlowMessage): boolean => {
    if (m.reply_to === null) return false;
    const parent = c.byId.get(m.reply_to);
    return parent === undefined || parent.type === "ask";
  };
  const isOrder = (m: SlowMessage): boolean => {
    const from = c.role(m.from);
    const to = c.role(m.to);
    return from !== null && to !== null && rank(from) >= rank(to);
  };
  // Only a sender with a rank chooses between an ask and an order; a notice from code or the
  // operator is no choice, so it is outside the base.
  const base = c.forModel.filter((m) => c.role(m.from) !== null);
  const counted = new Set(
    base.filter((m) => m.type === "ask" || isAnswer(m) || isOrder(m)).map((m) => m.id),
  );
  return judged({
    key: "ask_share",
    name: "messages from a ranked role that are asks, answers or orders from the same rank or above",
    unit: "%",
    value: pct(counted.size, base.length),
    base: base.length,
    detail: { counted: counted.size, stored: base.length },
    evidence: base.filter((m) => !counted.has(m.id)).map((m) => m.id),
  });
}

/** (6) Hops: asks from a role to the role above it, how many were answered and how many relayed. */
function relayed(c: Ctx): SlowMeasure {
  const hops = c.asks.filter((m) => {
    const from = c.role(m.from);
    const to = c.role(m.to);
    return from !== null && to !== null && rank(to) === rank(from) + 1;
  });
  const answered = hops.filter((h) =>
    c.input.messages.some(
      (m) => m.reply_to === h.id && c.holder(m.from) === c.holder(h.to) && m.at <= c.end,
    ),
  );
  const next = (h: SlowMessage): Role | undefined => {
    const to = c.role(h.to);
    return to === null ? undefined : RANKS[rank(to) + 1];
  };
  const passedOn = hops.filter(
    (h) =>
      h.card !== null &&
      c.asks.some(
        (n) =>
          c.holder(n.from) === c.holder(h.to) &&
          n.card === h.card &&
          n.at >= h.at &&
          n.at - h.at <= RELAY_MS &&
          c.role(n.to) === next(h),
      ),
  );
  return judged({
    key: "relayed",
    name: "hops that the receiving role relayed to the next role above within 30 minutes",
    unit: "%",
    value: pct(passedOn.length, hops.length),
    base: hops.length,
    detail: {
      hops: hops.length,
      answered: answered.length,
      answered_share: pct(answered.length, hops.length),
      relayed: passedOn.length,
    },
    evidence: passedOn.map((h) => h.id),
  });
}

/** (7) Chains: cards on which asks passed through 3 or more roles in the window. */
function chains(c: Ctx): SlowMeasure {
  const rolesOfCard = new Map<string, Set<Role>>();
  for (const a of c.asks) {
    if (a.card === null) continue;
    const set = rolesOfCard.get(a.card) ?? new Set<Role>();
    for (const role of [c.role(a.from), c.role(a.to)]) if (role !== null) set.add(role);
    rolesOfCard.set(a.card, set);
  }
  const cards = [...rolesOfCard].filter(([, roles]) => roles.size >= 3).map(([card]) => card);
  return judged({
    key: "chains",
    name: "cards on which asks passed through 3 or more roles",
    unit: "cards",
    value: cards.length,
    base: c.asks.length,
    detail: { cards },
    evidence: cards,
  });
}

/** (8) Turn starts of standing sessions with the cause `none`, and how many had a message pending. */
function noneTurns(c: Ctx): SlowMeasure {
  const wakes = c.input.wakes.filter((w) => c.inWindow(w.at));
  const none = wakes.filter((w) => w.cause === "none");
  const pending = (w: { at: number; session: string }): boolean => {
    const row = c.input.sessions.find((x) => x.session_id === w.session || x.name === w.session);
    const addrs = [w.session];
    if (row !== undefined) {
      addrs.push(row.session_id, row.name);
      if (row.project !== null) addrs.push(`tl:${row.project}`);
    }
    return c.input.messages.some(
      (m) => addrs.includes(m.to) && m.at <= w.at && (m.acked_at === null || m.acked_at > w.at),
    );
  };
  return judged({
    key: "none_turns",
    name: "turn starts of standing sessions with the cause none",
    unit: "%",
    value: pct(none.length, wakes.length),
    base: wakes.length,
    detail: {
      none: none.length,
      starts: wakes.length,
      with_pending_message: none.filter(pending).length,
    },
    evidence: new Set(none.map((w) => w.session)),
  });
}

/** (9) Messages stored for the owner, and the share with the class `owner-decision`. */
function ownerDecisions(c: Ctx): SlowMeasure {
  const toOwner = c.msgs.filter((m) => m.to === "owner");
  const decisions = toOwner.filter((m) => m.klass === "owner-decision");
  return judged({
    key: "owner_decisions",
    name: "messages for the owner that are decisions",
    unit: "%",
    value: pct(decisions.length, toOwner.length),
    base: toOwner.length,
    detail: { stored: toOwner.length, decisions: decisions.length },
    evidence: toOwner.filter((m) => m.klass !== "owner-decision").map((m) => m.id),
  });
}

/** The role and the TL group of an address: by its shape, or by the session whose id it is. */
function addressing(sessions: SlowLoopInput["sessions"]): Pick<Ctx, "role" | "holder"> {
  const byId = new Map(sessions.map((x) => [x.session_id, x]));
  const role = (addr: string): Role | null => {
    const shaped = roleOf(addr);
    if (shaped !== null) return shaped;
    const found = byId.get(addr)?.role;
    return found === undefined ? null : (SESSION_ROLES[found] ?? null);
  };
  // A session addressed by its id is the same party as the address its name is.
  const holder = (addr: string): string => byId.get(addr)?.name ?? addr;
  return { role, holder };
}

/** The nine measures of the 24 hours that end at `end`. */
export function slowLoopMeasures(input: SlowLoopInput, end: number): SlowLoop {
  const start = end - DAY;
  const inWindow = (at: number): boolean => at > start && at <= end;
  const msgs = input.messages.filter((m) => inWindow(m.at));
  const turns = input.turns.filter((t) => t.at <= end);
  const { role, holder } = addressing(input.sessions);
  const c: Ctx = {
    input,
    end,
    inWindow,
    sessions: new Map(input.sessions.map((s) => [s.session_id, s])),
    byId: new Map(input.messages.map((m) => [m.id, m])),
    msgs,
    turns,
    turnsIn: turns.filter((t) => inWindow(t.at)),
    asks: msgs.filter((m) => m.type === "ask"),
    forModel: msgs.filter((m) => {
      const r = role(m.to);
      return r === "engineer" || r === "tl" || r === "em";
    }),
    role,
    holder,
  };
  return {
    end: new Date(end).toISOString(),
    measures: [
      roleTokens(c),
      cardTokens(c),
      engineerContext(c),
      tlPending(c),
      askShare(c),
      relayed(c),
      chains(c),
      noneTurns(c),
      ownerDecisions(c),
    ],
  };
}

/** The thresholds in force: the defaults, with each key the config sets. */
export function thresholdsOf(
  set: Readonly<Record<string, number | undefined>> | undefined,
): Record<string, number> {
  return Object.fromEntries(SLOW_LOOP_THRESHOLDS.map((t) => [t.key, set?.[t.key] ?? t.default]));
}

/** The judged measures that are over their thresholds. */
export function breaches(
  loop: SlowLoop,
  set: Readonly<Record<string, number | undefined>> | undefined,
): Breach[] {
  const limits = thresholdsOf(set);
  return loop.measures.flatMap((m) => {
    const t = SLOW_LOOP_THRESHOLDS.find((x) => x.key === m.key);
    const limit = limits[m.key];
    if (t === undefined || limit === undefined || m.value === "not judged") return [];
    const over = t.dir === "upper" ? m.value > limit : m.value < limit;
    return over
      ? [{ measure: m, value: m.value, threshold: limit, evidence: breachEvidence(m, limit) }]
      : [];
  });
}

/** Everything `slowLoopMeasures` reads, taken from the store for the window that ends at `end`. */
export function readSlowLoopInput(
  store: Pick<Store, "messagesSince" | "listSessions" | "turnsSince" | "listWakes">,
  end: number,
  /** The earlier days whose windows the caller also reads. */
  back = 0,
): SlowLoopInput {
  return {
    messages: store.messagesSince(end - (back + 4) * DAY).map((m) => ({
      id: m.id,
      at: m.created_at,
      from: m.from_addr,
      to: m.to_addr,
      type: m.type,
      reply_to: m.reply_to,
      card: m.card_id ?? null,
      klass: m.message_class ?? null,
      acked_at: m.acked_at ?? null,
    })),
    sessions: store.listSessions().map((s) => ({
      session_id: s.session_id,
      name: s.name,
      role: s.role,
      card_id: s.card_id,
      project: s.project,
    })),
    turns: store.turnsSince(end - (back + MEDIAN_DAYS) * DAY).map((t) => ({
      session_id: t.session_id,
      at: t.at,
      input: t.input_tokens,
      cache_read: t.cache_read_tokens,
      cache_write: t.cache_creation_tokens,
      output: t.output_tokens,
    })),
    wakes: store.listWakes().map((w) => ({ at: w.time, session: w.session, cause: w.cause })),
  };
}

/** The lines of `devd metrics slow-loop`, one per measure. */
export function slowLoopLines(loop: SlowLoop): string[] {
  return [
    `24 hours to ${loop.end}`,
    ...loop.measures.map((m) => `${m.key} (${m.unit}): ${m.value} | base ${m.base} | ${m.name}`),
  ];
}
