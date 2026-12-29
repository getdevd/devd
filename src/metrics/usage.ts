/**
 * Token attribution and usage share. Pure: it reads segments and landing times, nothing else.
 * A segment is one session row.
 */

export interface UsageSegment {
  readonly role: string | null;
  readonly card_id: string | null;
  readonly started_at: number;
  readonly tokens: number;
}

export interface Attribution {
  /** Tokens of segments that have a card, by card, whatever the role. */
  readonly direct: ReadonlyMap<string, number>;
  readonly directTotal: number;
  /** Tokens of EM and TL segments with no card. */
  readonly coordination: number;
  /** Tokens of every other segment. */
  readonly unattributed: number;
  readonly total: number;
}

const WEEK_MS = 7 * 24 * 3_600_000;
const DAY_MS = 24 * 3_600_000;
/** 1970-01-01 was a Thursday; this is the first Monday 00:00 UTC. */
const FIRST_MONDAY_MS = 4 * DAY_MS;

/** The start of the UTC week (Monday 00:00 UTC) that holds the time. */
export function weekStart(ms: number): number {
  return FIRST_MONDAY_MS + Math.floor((ms - FIRST_MONDAY_MS) / WEEK_MS) * WEEK_MS;
}

/** The end of the UTC week that holds the time: the next Monday 00:00 UTC. */
export function weekEnd(ms: number): number {
  return weekStart(ms) + WEEK_MS;
}

export function attribute(segments: readonly UsageSegment[]): Attribution {
  const direct = new Map<string, number>();
  let directTotal = 0;
  let coordination = 0;
  let unattributed = 0;
  for (const s of segments) {
    if (s.card_id !== null) {
      direct.set(s.card_id, (direct.get(s.card_id) ?? 0) + s.tokens);
      directTotal += s.tokens;
    } else if (s.role === "em" || s.role === "operator" || s.role === "tl")
      coordination += s.tokens;
    else unattributed += s.tokens;
  }
  return {
    direct,
    directTotal,
    coordination,
    unattributed,
    total: directTotal + coordination + unattributed,
  };
}

/** True for the long-lived coordination roles, whose usage is counted by turn time. */
export function isCoordinationRole(role: string | null): boolean {
  return role === "em" || role === "operator" || role === "tl";
}

/**
 * One segment per turn, at the turn's own time (the session start for a turn with no time).
 * A running EM or TL session lives for days: its turns count in the window they happened in.
 */
export function turnSegments(
  session: Pick<UsageSegment, "role" | "card_id" | "started_at">,
  turns: readonly {
    readonly at: number | null;
    readonly input: number;
    readonly cache_read: number;
    readonly cache_write: number;
    readonly output: number;
  }[],
): UsageSegment[] {
  return turns.map((t) => ({
    role: session.role,
    card_id: session.card_id,
    started_at: t.at ?? session.started_at,
    tokens: t.input + t.cache_read + t.cache_write + t.output,
  }));
}

/** The segments that start in the half-open window [start, end). A segment is never split. */
export function inWindow(
  segments: readonly UsageSegment[],
  start: number,
  end: number,
): UsageSegment[] {
  return segments.filter((s) => s.started_at >= start && s.started_at < end);
}

/** Coordination tokens divided by the landings in [start, end); null with no landing. */
export function coordinationPerLanded(
  coordination: number,
  landings: readonly number[],
  start: number,
  end: number,
): number | null {
  const n = landings.filter((t) => t >= start && t < end).length;
  return n === 0 ? null : coordination / n;
}

/** Tokens over the weekly limit, in percent; null when no limit is configured. */
export function weekShare(tokens: number, limit: number | undefined): number | null {
  return limit === undefined ? null : (tokens * 100) / limit;
}

/** The session fields that a usage segment reads. */
export type UsageSession = Pick<UsageSegment, "role" | "card_id" | "started_at"> & {
  readonly input_tokens: number | null;
  readonly cache_read_tokens: number | null;
  readonly cache_creation_tokens: number | null;
  readonly output_tokens: number | null;
};

/**
 * The usage segments of the sessions: a coordination session counts by turn time (`turns[i]`
 * is its turns, null when none were found), any other session as one segment at its start
 * with its stored totals. With `anyRole`, a session of any role counts by turn time when its
 * turns are known: the 24-hour figure needs this, as an Engineer can run for more than a day.
 */
export function sessionSegments(
  sessions: readonly UsageSession[],
  turns: readonly (Parameters<typeof turnSegments>[1] | null)[],
  anyRole = false,
): UsageSegment[] {
  return sessions.flatMap((r, i) => {
    const own = turns[i] ?? null;
    if ((anyRole || isCoordinationRole(r.role)) && own !== null) return turnSegments(r, own);
    return [
      {
        role: r.role,
        card_id: r.card_id,
        started_at: r.started_at,
        tokens:
          (r.input_tokens ?? 0) +
          (r.cache_read_tokens ?? 0) +
          (r.cache_creation_tokens ?? 0) +
          (r.output_tokens ?? 0),
      },
    ];
  });
}

export interface TokensPerLanded {
  /** Every token of every role in the 24 hours up to `now`. */
  readonly tokens: number;
  /** The distinct cards with a landing in the window. */
  readonly cards: number;
  /** `tokens / cards`; null when no card landed. */
  readonly per_card: number | null;
}

/**
 * Tokens per landed card of the 24 hours before `now`: all roles, divided by the distinct
 * cards with a landing in the window. The window may start before the UTC week.
 */
export function tokensPerLandedCard(
  segments: readonly UsageSegment[],
  landings: readonly { readonly card: string; readonly at: number }[],
  now: number,
): TokensPerLanded {
  const start = now - DAY_MS;
  const tokens = attribute(inWindow(segments, start, now + 1)).total;
  const cards = new Set(landings.filter((l) => l.at >= start && l.at <= now).map((l) => l.card))
    .size;
  return { tokens, cards, per_card: cards === 0 ? null : tokens / cards };
}
