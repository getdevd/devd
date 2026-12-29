import { Database } from "bun:sqlite";
import { z } from "zod";
import { err, ok, type Result } from "../core/result.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

/** A round from this one on is late: a new blocking finding there is churn. */
const LATE_ROUND = 3;

const EventRow = z.object({ at: z.number(), card: z.string().nullable() });
const LandingRow = z.object({ at: z.number(), rounds: z.number() });
const VerdictRow = z.object({
  id: z.number(),
  card_id: z.string(),
  findings: z.string(),
  at: z.number(),
  carried_from_tree: z.string().nullable(),
});
const ReplyRow = z.object({ at: z.number(), kind: z.string() });
const StoredFinding = z.looseObject({
  id: z.string().optional(),
  severity: z.string(),
  disposition: z.string().optional(),
});

/** One UTC day of the review trend. */
type TrendDay = {
  readonly day: string;
  /** `review.call` events with a PASS or FAIL outcome. */
  readonly review_calls: number;
  readonly cards_reviewed: number;
  readonly landed_cards: number;
  /** The mean and the highest count of review rounds of the cards landed that day. */
  readonly mean_round: number | null;
  readonly max_round: number | null;
  /** `review.refused` events for a reached cap, and their distinct cards. */
  readonly cap_blocks: number;
  readonly cap_block_cards: number;
  /** Blocking findings in round 3 or later whose id is in no earlier row of the card. */
  readonly late_new_findings: number;
  readonly replies: number;
  readonly disputed: number;
  /** Disputed replies over all replies; null on a day with none. */
  readonly dispute_rate: number | null;
};

const dayOf = (at: number): string => new Date(at - (at % DAY_MS)).toISOString().slice(0, 10);

/** The rows of `rows` per day. */
function perDay<T extends { readonly at: number }>(rows: readonly T[]): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const r of rows) out.set(dayOf(r.at), [...(out.get(dayOf(r.at)) ?? []), r]);
  return out;
}

const isBlocking = (f: z.infer<typeof StoredFinding>): boolean =>
  (f.severity === "blocker" || f.severity === "major") &&
  (f.disposition ?? "blocking") === "blocking";

/** The late new blocking findings of every review row in the range, as rows with their time. */
function lateNew(rows: readonly z.infer<typeof VerdictRow>[], from: number): { at: number }[] {
  const out: { at: number }[] = [];
  const seen = new Map<string, Set<string>>();
  const round = new Map<string, number>();
  for (const r of rows) {
    if (r.carried_from_tree !== null) continue;
    const ids = seen.get(r.card_id) ?? new Set<string>();
    const n = (round.get(r.card_id) ?? 0) + 1;
    round.set(r.card_id, n);
    seen.set(r.card_id, ids);
    const findings = z
      .array(StoredFinding)
      .parse(JSON.parse(r.findings))
      .map((f, i) => ({ ...f, id: f.id ?? `FL${r.id}x${i + 1}` }));
    const late = n >= LATE_ROUND && r.at >= from;
    for (const f of findings) if (late && isBlocking(f) && !ids.has(f.id)) out.push({ at: r.at });
    for (const f of findings) ids.add(f.id);
  }
  return out;
}

/** The trend rows of one store, read-only. */
function readTrend(db: Database, from: number, to: number) {
  const events = (kind: string, where: string) =>
    z.array(EventRow).parse(
      db
        .query(
          `SELECT at, json_extract(data, '$.card') AS card FROM events
             WHERE kind = ? AND at >= ? AND at < ? AND ${where}`,
        )
        .all(kind, from, to),
    );
  const calls = events("review.call", "json_extract(data, '$.outcome') IN ('PASS', 'FAIL')");
  const blocks = events(
    "review.refused",
    "json_extract(data, '$.reason') IN ('cap-reached', 'rebase-cap-reached')",
  );
  const landings = z.array(LandingRow).parse(
    db
      .query(
        `SELECT l.at, (SELECT COUNT(*) FROM review_verdicts v
           WHERE v.card_id = l.card_id AND v.carried_from_tree IS NULL) AS rounds
         FROM ship_landings l WHERE l.at >= ? AND l.at < ?`,
      )
      .all(from, to),
  );
  const verdicts = z.array(VerdictRow).parse(
    db
      .query(
        `SELECT id, card_id, findings, at, carried_from_tree FROM review_verdicts
         WHERE card_id IN (SELECT card_id FROM review_verdicts WHERE at >= ? AND at < ?)
           AND at < ? ORDER BY id`,
      )
      .all(from, to, to),
  );
  const replies = z
    .array(ReplyRow)
    .parse(db.query("SELECT at, kind FROM finding_replies WHERE at >= ? AND at < ?").all(from, to));
  return { calls, blocks, landings, late: lateNew(verdicts, from), replies };
}

/**
 * The review trend of the last `days` UTC days up to `now`, one row per day, oldest first. It
 * opens the store read-only.
 */
export function reviewTrend(path: string, now: number, days: number): Result<TrendDay[], string> {
  const today = now - (now % DAY_MS);
  const from = today - (days - 1) * DAY_MS;
  let db: Database | undefined;
  try {
    db = new Database(path, { readonly: true });
    const t = readTrend(db, from, today + DAY_MS);
    const calls = perDay(t.calls);
    const blocks = perDay(t.blocks);
    const landings = perDay(t.landings);
    const late = perDay(t.late);
    const replies = perDay(t.replies);
    return ok(
      Array.from({ length: days }, (_, i): TrendDay => {
        const day = dayOf(from + i * DAY_MS);
        const c = calls.get(day) ?? [];
        const b = blocks.get(day) ?? [];
        const rounds = (landings.get(day) ?? []).map((l) => l.rounds);
        const r = replies.get(day) ?? [];
        const disputed = r.filter((x) => x.kind === "disputed").length;
        return {
          day,
          review_calls: c.length,
          cards_reviewed: new Set(c.map((x) => x.card)).size,
          landed_cards: rounds.length,
          mean_round:
            rounds.length === 0 ? null : rounds.reduce((a, x) => a + x, 0) / rounds.length,
          max_round: rounds.length === 0 ? null : Math.max(...rounds),
          cap_blocks: b.length,
          cap_block_cards: new Set(b.map((x) => x.card)).size,
          late_new_findings: (late.get(day) ?? []).length,
          replies: r.length,
          disputed,
          dispute_rate: r.length === 0 ? null : disputed / r.length,
        };
      }),
    );
  } catch (e) {
    return err(`cannot read ${path}: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    db?.close();
  }
}
