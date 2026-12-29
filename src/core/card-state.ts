import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { z } from "zod";
import { normalizeSpecText } from "./spec-text.ts";

/**
 * The two-level state of a card, first slice: the spec gate. A card is `draft` (its text has no
 * passed spec review) or `ready` (it has one). The row stores the text revision and the revision
 * that passed the spec review, so "the current text has a passed spec review" is one comparison.
 * This module is the only writer of `card_state` and `state_log`.
 */

export type CardPlace =
  | { readonly state: "draft"; readonly substate: "unreviewed" | "spec-failed" }
  | { readonly state: "ready"; readonly substate: "queued" };

export const CardStateRow = z.strictObject({
  card_id: z.string().min(1),
  state: z.enum(["draft", "ready"]),
  substate: z.enum(["unreviewed", "spec-failed", "queued"]),
  seq: z.number().int().nonnegative(),
  text_rev: z.number().int().positive(),
  spec_rev: z.number().int().positive().nullable(),
  text_sha: z.string(),
  updated_at: z.number().int().nonnegative(),
});
export type CardStateRow = z.infer<typeof CardStateRow>;

/** The SQL of migration 135. The design document holds the same block. */
export const CARD_STATE_SQL = `CREATE TABLE IF NOT EXISTS card_state (
  card_id TEXT PRIMARY KEY,
  state TEXT NOT NULL CHECK (state IN ('draft', 'ready')),
  substate TEXT NOT NULL CHECK (substate IN ('unreviewed', 'spec-failed', 'queued')),
  seq INTEGER NOT NULL CHECK (seq >= 0),
  text_rev INTEGER NOT NULL CHECK (text_rev >= 1),
  spec_rev INTEGER CHECK (spec_rev IS NULL OR spec_rev >= 1),
  text_sha TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (
    (state = 'draft' AND substate IN ('unreviewed', 'spec-failed'))
    OR (state = 'ready' AND substate = 'queued')
  )
) STRICT;
CREATE TABLE IF NOT EXISTS state_log (
  entity TEXT NOT NULL CHECK (entity IN ('card')),
  key TEXT NOT NULL,
  seq INTEGER NOT NULL,
  from_state TEXT,
  from_substate TEXT,
  to_state TEXT NOT NULL CHECK (to_state IN ('draft', 'ready')),
  to_substate TEXT NOT NULL CHECK (to_substate IN ('unreviewed', 'spec-failed', 'queued')),
  cause TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (entity, key, seq)
) STRICT;`;

/** The static transition table: from `state/substate` to the places a card may move to. */
const TRANSITIONS: Readonly<Record<"card", Readonly<Record<string, readonly string[]>>>> = {
  card: {
    "draft/unreviewed": ["draft/unreviewed", "draft/spec-failed", "ready/queued"],
    // A decision on a capped card clears a failed card's pass again: spec-failed stays spec-failed.
    "draft/spec-failed": ["draft/unreviewed", "draft/spec-failed", "ready/queued"],
    "ready/queued": ["draft/unreviewed", "draft/spec-failed"],
  },
};

const placeOf = (p: { state: string; substate: string }): string => `${p.state}/${p.substate}`;

/** The hash of title and description that `text_sha` holds. */
export const textSha = (title: string, description: string): string =>
  createHash("sha256").update(`${title}\n${description}`).digest("hex");

export type StatePatch = {
  readonly text_rev?: number;
  readonly spec_rev?: number | null;
  readonly text_sha?: string;
};

export type AdvanceResult = { readonly applied: boolean; readonly row: CardStateRow };

/** The row of a card, or null when no text of it was saved. */
export function readCardState(db: Database, card: string): CardStateRow | null {
  const row = db.query("SELECT * FROM card_state WHERE card_id = $card").get({ card });
  return row === null ? null : CardStateRow.parse(row);
}

/**
 * True when the card's current text has a passed spec review: the one answer every reader of
 * the spec gate uses.
 */
export const specPassedRow = (row: CardStateRow | null): boolean =>
  row !== null && row.state === "ready" && row.spec_rev !== null && row.spec_rev === row.text_rev;

/**
 * Changes one row and writes one `state_log` row, in one transaction. A stale `expectedSeq`
 * writes nothing and returns the current row. A change that the transition table of the entity
 * does not list throws.
 */
export function advance(
  db: Database,
  now: number,
  entity: "card",
  key: string,
  expectedSeq: number,
  to: CardPlace,
  cause: string,
  patch: StatePatch = {},
): AdvanceResult {
  return db.transaction((): AdvanceResult => {
    const row = readCardState(db, key);
    if (row === null) throw new Error(`no ${entity} state for ${key}`);
    if (row.seq !== expectedSeq) return { applied: false, row };
    const allowed = TRANSITIONS[entity][placeOf(row)] ?? [];
    if (!allowed.includes(placeOf(to)))
      throw new Error(`${entity} ${key}: ${placeOf(row)} to ${placeOf(to)} is not a transition`);
    const next: CardStateRow = {
      ...row,
      state: to.state,
      substate: to.substate,
      seq: row.seq + 1,
      text_rev: patch.text_rev ?? row.text_rev,
      spec_rev: patch.spec_rev === undefined ? row.spec_rev : patch.spec_rev,
      text_sha: patch.text_sha ?? row.text_sha,
      updated_at: now,
    };
    db.query(
      `UPDATE card_state SET state = $state, substate = $substate, seq = $seq,
         text_rev = $text_rev, spec_rev = $spec_rev, text_sha = $text_sha, updated_at = $updated_at
       WHERE card_id = $card_id`,
    ).run(next);
    logChange(db, entity, key, next.seq, row, to, cause, now);
    return { applied: true, row: next };
  })();
}

function logChange(
  db: Database,
  entity: string,
  key: string,
  seq: number,
  from: { state: string; substate: string } | null,
  to: CardPlace,
  cause: string,
  at: number,
): void {
  db.query(
    `INSERT INTO state_log (entity, key, seq, from_state, from_substate, to_state, to_substate, cause, at)
     VALUES ($entity, $key, $seq, $from_state, $from_substate, $to_state, $to_substate, $cause, $at)`,
  ).run({
    entity,
    key,
    seq,
    from_state: from?.state ?? null,
    from_substate: from?.substate ?? null,
    to_state: to.state,
    to_substate: to.substate,
    cause,
    at,
  });
}

const UNREVIEWED: CardPlace = { state: "draft", substate: "unreviewed" };
const FAILED: CardPlace = { state: "draft", substate: "spec-failed" };
const QUEUED: CardPlace = { state: "ready", substate: "queued" };

/**
 * The card-text handler. A text with a new hash raises `text_rev` by 1 and moves a card that
 * passed or failed to `draft/unreviewed`; `spec_rev` is kept. The same text writes nothing. The
 * first text of a card creates the row at `text_rev` 1.
 */
export function onCardText(
  db: Database,
  now: number,
  card: string,
  title: string,
  description: string,
): void {
  const sha = textSha(title, description);
  const row = readCardState(db, card);
  if (row === null) {
    db.query(
      `INSERT INTO card_state (card_id, state, substate, seq, text_rev, spec_rev, text_sha, updated_at)
       VALUES ($card, 'draft', 'unreviewed', 1, 1, NULL, $sha, $now)`,
    ).run({ card, sha, now });
    logChange(db, "card", card, 1, null, UNREVIEWED, "text-saved", now);
    return;
  }
  if (row.text_sha === sha) return;
  advance(db, now, "card", card, row.seq, UNREVIEWED, "text-edited", {
    text_rev: row.text_rev + 1,
    text_sha: sha,
  });
}

/**
 * The spec-review handler. `rev` is the text revision the review read. The verdict applies
 * only when it still equals the stored `text_rev`: a PASS sets `spec_rev` and `ready/queued`, a
 * FAIL sets `draft/spec-failed`. A review of an older text changes nothing.
 */
export function onSpecVerdict(
  db: Database,
  now: number,
  card: string,
  rev: number,
  verdict: "PASS" | "FAIL",
): boolean {
  const row = readCardState(db, card);
  if (row === null || row.text_rev !== rev) return false;
  // A second PASS of a revision that already passed changes nothing.
  if (verdict === "PASS" && specPassedRow(row)) return false;
  if (verdict === "PASS")
    return advance(db, now, "card", card, row.seq, QUEUED, "spec-pass", { spec_rev: rev }).applied;
  return advance(db, now, "card", card, row.seq, FAILED, "spec-fail").applied;
}

/**
 * A decision on a capped card. A split or scope decision makes the card `draft/spec-failed` and
 * clears `spec_rev`, so no earlier pass is reused. A waive decision opens the same text for a new
 * review: a failed card becomes `draft/unreviewed`.
 */
export function onSpecDecision(db: Database, now: number, card: string, choice: string): boolean {
  const row = readCardState(db, card);
  if (row === null) return false;
  if (choice === "waive")
    return row.substate === "spec-failed"
      ? advance(db, now, "card", card, row.seq, UNREVIEWED, "spec-decision-waive").applied
      : false;
  return advance(db, now, "card", card, row.seq, FAILED, `spec-decision-${choice}`, {
    spec_rev: null,
  }).applied;
}

type OldReview = { verdict: string; draft: string | null; draft_sha256: string };

/** The place that the newest review gives the text, by the forms admission accepted before. */
function placeOfReview(review: OldReview | null, description: string): CardPlace {
  if (review === null) return UNREVIEWED;
  const same =
    review.draft === description ||
    review.draft_sha256 === createHash("sha256").update(description).digest("hex") ||
    (review.draft !== null && normalizeSpecText(review.draft) === normalizeSpecText(description));
  if (!same) return UNREVIEWED;
  return review.verdict === "PASS" ? QUEUED : review.verdict === "FAIL" ? FAILED : UNREVIEWED;
}

/**
 * The migration's backfill: one row for each saved card text. The state follows the forms
 * that admission accepted before this table: the newest review is of the text by equal draft,
 * equal hash or equal normalized draft. The normalizer is used here and nowhere else.
 */
export function backfillCardState(db: Database, now: number): void {
  const texts = db
    .query<{ card_id: string; title: string; description: string }, []>(
      `SELECT card_id, title, description FROM card_texts t
       WHERE saved_at = (SELECT MAX(saved_at) FROM card_texts WHERE card_id = t.card_id)
         AND connection = (SELECT MIN(connection) FROM card_texts
                           WHERE card_id = t.card_id AND saved_at = t.saved_at)`,
    )
    .all();
  for (const t of texts) {
    const rev = db
      .query<{ rev: number | null }, { card: string }>(
        `SELECT json_extract(data, '$.rev') AS rev FROM events
         WHERE kind = 'card.text-rev' AND json_extract(data, '$.card') = $card
           AND json_type(data, '$.rev') IN ('integer', 'real')
         ORDER BY id DESC LIMIT 1`,
      )
      .get({ card: t.card_id })?.rev;
    const textRev = rev !== null && rev !== undefined && rev >= 1 ? Math.floor(rev) : 1;
    const review = db
      .query<OldReview, { card: string }>(
        `SELECT verdict, draft, draft_sha256 FROM spec_reviews
         WHERE card_id = $card ORDER BY round DESC LIMIT 1`,
      )
      .get({ card: t.card_id });
    const place = placeOfReview(review, t.description);
    const inserted = db
      .query(
        `INSERT OR IGNORE INTO card_state (card_id, state, substate, seq, text_rev, spec_rev, text_sha, updated_at)
       VALUES ($card, $state, $substate, 1, $rev, $spec, $sha, $now)`,
      )
      .run({
        card: t.card_id,
        state: place.state,
        substate: place.substate,
        rev: textRev,
        spec: place === QUEUED ? textRev : null,
        sha: textSha(t.title, t.description),
        now,
      });
    if (inserted.changes === 1) logChange(db, "card", t.card_id, 1, null, place, "backfill", now);
  }
}
