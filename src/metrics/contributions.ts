/**
 * Who did the work of a card: each session's counted turns grouped by the runner, model and CLI
 * version that ran them. Pure: it reads stored turn rows, so a retry, a resume and a handoff to
 * another runner each stay visible, and one turn is never counted twice (the store keys it).
 */
import type { TurnRow } from "../core/store.ts";

/** One counted turn of a contribution: its stored identity, time and attributable token total. */
export interface TurnRecord {
  readonly id: string;
  readonly at: number;
  readonly tokens: number;
}

export interface Contribution {
  readonly card: string;
  /** The session row's id: two sessions of one name (a retry, a handoff) stay apart. */
  readonly session_id: string;
  readonly session: string;
  /** The runner that ran the turns; a row stored before runners were recorded is `claude`. */
  readonly runner: string;
  readonly model: string | null;
  readonly version: string | null;
  readonly turns: number;
  readonly tokens: number;
  /** The contribution's turns, oldest first; their tokens sum to `tokens`. */
  readonly turn_records: readonly TurnRecord[];
}

interface ContributingSession {
  readonly session_id: string;
  readonly name: string;
  readonly card_id: string | null;
}

/** One contribution per session, runner, model and version, ordered by session then first turn. */
export function contributionsOf(
  session: ContributingSession,
  turns: readonly TurnRow[],
): Contribution[] {
  if (session.card_id === null) return [];
  const groups = new Map<
    string,
    { -readonly [K in keyof Contribution]: Contribution[K] } & { turn_records: TurnRecord[] }
  >();
  for (const t of turns) {
    const runner = t.tool ?? "claude";
    const key = `${runner}\0${t.model ?? ""}\0${t.cli_version ?? ""}`;
    const g = groups.get(key) ?? {
      card: session.card_id,
      session_id: session.session_id,
      session: session.name,
      runner,
      model: t.model,
      version: t.cli_version,
      turns: 0,
      tokens: 0,
      turn_records: [],
    };
    const tokens = t.input_tokens + t.cache_read_tokens + t.cache_creation_tokens + t.output_tokens;
    g.turns++;
    g.tokens += tokens;
    g.turn_records.push({ id: t.message_id, at: t.at, tokens });
    groups.set(key, g);
  }
  return [...groups.values()];
}

export function contributionLine(c: Contribution): string {
  return (
    `contribution card ${c.card} session ${c.session} (${c.session_id}): runner ${c.runner}  ` +
    `model ${c.model ?? "unknown"}  version ${c.version ?? "unknown"}  ${c.turns} turns  ${c.tokens} tokens`
  );
}
