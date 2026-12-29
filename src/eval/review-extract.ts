import { Database } from "bun:sqlite";
import { basename } from "node:path";
import { z } from "zod";
import { err, ok, type Result } from "../core/result.ts";
import type { RunDeps } from "../core/run.ts";
import { SECRET_PATTERNS } from "../core/secret-text.ts";
import { ReviewHistory } from "../core/store.ts";
import { cardTextRefusal } from "../gates/review/gate.ts";
import { sample } from "./replay.ts";
import { ReviewCase } from "./review.ts";
import { gitIn, hasObject } from "./review-repo.ts";

type VerdictRow = ReviewHistory["review_verdicts"][number];

const CardRow = z.object({ card_id: z.string(), repo: z.string(), commit_sha: z.string() });
const CallRow = z.object({ at: z.number(), data: z.string() });
const CallData = z.looseObject({
  card: z.string(),
  round: z.number(),
  base_commit: z.string(),
  head_tree: z.string(),
  outcome: z.string(),
  input_tokens: z.number().nullable().optional(),
  cache_read_tokens: z.number().nullable().optional(),
});
const TextRow = z.object({ title: z.string(), description: z.string() });
const Count = z.object({ n: z.number() });

type ExtractOptions = {
  /** The store, opened read-only. */
  readonly db: string;
  /** The local clone that holds the objects; cards of a repo of the same basename qualify. */
  readonly repo: string;
  readonly clean: number;
  readonly fixRounds: number;
  readonly seed: number;
  /** A round whose call had more input plus cached tokens than this is skipped. */
  readonly maxTokens: number;
  readonly deps: RunDeps;
};

type Extracted = {
  readonly cases: ReviewCase[];
  /** One line per card or round left out. */
  readonly skipped: string[];
  /** How many cards or rounds each reason left out. */
  readonly reasons: Record<string, number>;
};

/** A round left out: the line printed and the reason counted. */
class Skip {
  readonly reason: string;
  readonly line: string;
  constructor(reason: string, line: string) {
    this.reason = reason;
    this.line = line;
  }
}

const skip = (reason: string, subject: string): Skip => new Skip(reason, `${subject}: ${reason}`);

/** A directory name for a case. */
const safe = (text: string): string => text.replace(/[^A-Za-z0-9._-]/g, "_");

/** Read-only queries of the store. */
class StoreReader {
  readonly #db: Database;
  constructor(db: Database) {
    this.#db = db;
  }
  count(sql: string, ...args: (string | number)[]): number {
    return Count.parse(this.#db.query(sql).get(...args)).n;
  }
  landedCards(): z.infer<typeof CardRow>[] {
    return z
      .array(CardRow)
      .parse(
        this.#db
          .query(
            "SELECT c.card_id, c.repo, l.commit_sha FROM cards c JOIN ship_landings l ON l.card_id = c.card_id ORDER BY c.card_id",
          )
          .all(),
      );
  }
  rows(card: string): VerdictRow[] {
    return ReviewHistory.shape.review_verdicts.parse(
      this.#db.query("SELECT * FROM review_verdicts WHERE card_id = ? ORDER BY id").all(card),
    );
  }
  replies(card: string, before: number) {
    return ReviewHistory.shape.finding_replies.parse(
      this.#db
        .query("SELECT * FROM finding_replies WHERE card_id = ? AND at < ? ORDER BY id")
        .all(card, before),
    );
  }
  budget(card: string) {
    const row = this.#db.query("SELECT * FROM review_budgets WHERE card_id = ?").get(card);
    return row === null ? null : ReviewHistory.shape.review_budget.parse(row);
  }
  verifications(card: string, base: string, tree: string) {
    return ReviewHistory.shape.verifications.parse(
      this.#db
        .query(
          "SELECT * FROM verifications WHERE card_id = ? AND base_commit = ? AND tree_id = ? AND repo_key = '' ORDER BY stage",
        )
        .all(card, base, tree),
    );
  }
  text(card: string) {
    const row = this.#db
      .query(
        "SELECT title, description FROM card_texts WHERE card_id = ? ORDER BY saved_at DESC LIMIT 1",
      )
      .get(card);
    return row === null ? null : TextRow.parse(row);
  }
  calls(card: string) {
    return z
      .array(CallRow)
      .parse(
        this.#db
          .query(
            "SELECT at, data FROM events WHERE kind = 'review.call' AND json_extract(data, '$.card') = ? ORDER BY id",
          )
          .all(card),
      )
      .map((r) => ({ at: r.at, data: CallData.safeParse(JSON.parse(r.data)) }))
      .flatMap((r) => (r.data.success ? [{ at: r.at, ...r.data.data }] : []));
  }
}

/** Why a landed card does not qualify, or null when it does. */
function cardSkip(s: StoreReader, card: string, commit: string): Skip | null {
  if (s.count("SELECT COUNT(*) AS n FROM card_repos WHERE card_id = ?", card) > 1)
    return skip("a card of several repositories", card);
  if (
    s.count("SELECT COUNT(*) AS n FROM pmv_verdicts WHERE card_id = ? AND verdict = 'FAIL'", card) >
    0
  )
    return skip("a FAIL pmv verdict", card);
  const pass =
    "SELECT COUNT(*) AS n FROM pmv_verdicts WHERE card_id = ? AND commit_sha = ? AND verdict = 'PASS'";
  if (s.count(pass, card, commit) === 0) return skip("no PASS pmv verdict for the landing", card);
  if (
    s.count("SELECT COUNT(*) AS n FROM followups WHERE card_id = ? AND status = 'filed'", card) > 0
  )
    return skip("a filed follow-up", card);
  const text = s.text(card);
  if (text === null) return skip("no card text", card);
  // The same check runReview makes: a case it would refuse in every trial is left out here.
  if (cardTextRefusal(text.description) !== null) return skip("card text refused by review", card);
  return null;
}

/** The tree of the latest earlier row at the same base: the delta base of a round. */
const deltaBase = (earlier: readonly VerdictRow[], base: string): string | null =>
  earlier.filter((r) => r.carried_from_tree === null && r.base_commit === base).at(-1)?.head_tree ??
  null;

type Round = {
  readonly kind: "clean" | "fix-round";
  readonly card: string;
  readonly row: VerdictRow;
};

/** The `review.call` event of a round: its key and verdict, nearest to the row in time. */
function callOf(s: StoreReader, card: string, row: VerdictRow) {
  return s
    .calls(card)
    .filter(
      (c) =>
        c.round === row.round &&
        c.base_commit === row.base_commit &&
        c.head_tree === row.head_tree &&
        c.outcome === row.verdict,
    )
    .sort((a, b) => Math.abs(a.at - row.at) - Math.abs(b.at - row.at))[0];
}

/** Why a round cannot be a case: its rows, objects or call. Null when it can. */
async function roundSkip(
  s: StoreReader,
  r: Round,
  earlier: readonly VerdictRow[],
  opts: ExtractOptions,
): Promise<string | null> {
  const { row } = r;
  const own = [...earlier, row].filter(
    (x) => x.carried_from_tree === null && x.rebase_review === row.rebase_review,
  );
  if (own.length < row.round) return "fewer rows than the round";
  const delta = r.kind === "fix-round" ? deltaBase(earlier, row.base_commit) : null;
  for (const id of [row.base_commit, row.head_tree, ...(delta === null ? [] : [delta])])
    if (!(await hasObject(opts.repo, id, opts.deps))) return "an object is missing";
  const call = callOf(s, r.card, row);
  if (call === undefined) return "no review.call with its verdict";
  if ((call.input_tokens ?? 0) + (call.cache_read_tokens ?? 0) > opts.maxTokens)
    return "over --max-tokens";
  return null;
}

/** The case of one round, or why it is left out. */
async function caseOf(s: StoreReader, r: Round, opts: ExtractOptions): Promise<ReviewCase | Skip> {
  const { card, row } = r;
  const subject = `${card} round ${row.round} (${r.kind})`;
  const earlier = s.rows(card).filter((x) => x.id < row.id);
  const why = await roundSkip(s, r, earlier, opts);
  if (why !== null) return skip(why, subject);
  const verifications = s.verifications(card, row.base_commit, row.head_tree);
  if (verifications.length === 0) return skip("no verification row", subject);
  const text = s.text(card);
  if (text === null) return skip("no card text", subject);
  const fix = r.kind === "fix-round";
  const c = ReviewCase.parse({
    name: fix ? `fix-${safe(card)}-${row.id}` : `clean-${safe(card)}`,
    kind: r.kind,
    repo: opts.repo,
    base_commit: row.base_commit,
    head_tree: row.head_tree,
    round_at: row.at,
    card: { id: card, title: text.title, description: text.description },
    restore: {
      review_verdicts: fix ? earlier : [],
      finding_replies: fix ? s.replies(card, row.at) : [],
      review_budget: fix ? s.budget(card) : null,
      verifications,
    },
  });
  const secret = SECRET_PATTERNS.find((p) => p.test(JSON.stringify(c)));
  if (secret !== undefined)
    return skip(`refused, the text matches the secret pattern ${secret.source}`, subject);
  return c;
}

/** The clean round and the fix round of a qualifying card, or why each is left out. */
async function roundsOf(
  s: StoreReader,
  card: string,
  commit: string,
  opts: ExtractOptions,
): Promise<(Round | Skip)[]> {
  const rows = s.rows(card);
  const out: (Round | Skip)[] = [];
  const tree = await gitIn(
    opts.repo,
    ["rev-parse", "--verify", "--quiet", `${commit}^{tree}`],
    opts.deps,
  );
  const landed = rows.filter(
    (r) =>
      r.verdict === "PASS" && r.carried_from_tree === null && tree.ok && r.head_tree === tree.value,
  );
  const clean = landed.at(-1);
  if (!tree.ok) out.push(skip("the landing commit is missing", card));
  else if (clean !== undefined) out.push({ kind: "clean", card, row: clean });
  const fix = rows
    .filter((r, i) => {
      const before = rows[i - 1];
      return (
        r.verdict === "PASS" &&
        r.round >= 2 &&
        r.carried_from_tree === null &&
        before?.verdict === "FAIL"
      );
    })
    .at(-1);
  if (fix === undefined) return out;
  if (s.count("SELECT COUNT(*) AS n FROM finding_waivers WHERE card_id = ?", card) > 0)
    out.push(skip("a waiver on a fix-round card", card));
  else out.push({ kind: "fix-round", card, row: fix });
  return out;
}

/** Every qualifying case of the store, by set, and every card or round left out. */
async function collect(s: StoreReader, opts: ExtractOptions) {
  const skipped: Skip[] = [];
  const found: { clean: ReviewCase[]; fix: ReviewCase[] } = { clean: [], fix: [] };
  const cards = s.landedCards().filter((c) => basename(c.repo) === basename(opts.repo));
  for (const card of cards) {
    const bad = cardSkip(s, card.card_id, card.commit_sha);
    const rounds = bad === null ? await roundsOf(s, card.card_id, card.commit_sha, opts) : [bad];
    for (const r of rounds) {
      const c = r instanceof Skip ? r : await caseOf(s, r, opts);
      if (c instanceof Skip) skipped.push(c);
      else if (c.kind === "clean") found.clean.push(c);
      else found.fix.push(c);
    }
  }
  return { found, skipped };
}

/**
 * The clean and fix-round review cases of a store: rounds of landed one-repo cards of the repo
 * of `--repo` with a PASS pmv verdict for the landing, no FAIL one and no filed follow-up,
 * sampled by the seed. It opens the store read-only.
 */
export async function extractReview(opts: ExtractOptions): Promise<Result<Extracted, string>> {
  let db: Database | undefined;
  try {
    db = new Database(opts.db, { readonly: true });
  } catch (e) {
    return err(`cannot read ${opts.db}: ${e instanceof Error ? e.message : String(e)}`);
  }
  try {
    const { found, skipped } = await collect(new StoreReader(db), opts);
    const reasons: Record<string, number> = {};
    for (const x of skipped) reasons[x.reason] = (reasons[x.reason] ?? 0) + 1;
    const cases = [
      ...sample(found.clean, opts.clean, opts.seed, (c) => c.name),
      ...sample(found.fix, opts.fixRounds, opts.seed, (c) => c.name),
    ];
    return ok({ cases, skipped: skipped.map((x) => x.line), reasons });
  } catch (e) {
    return err(`cannot read ${opts.db}: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    db.close();
  }
}
