/**
 * Restoring a review case into a scratch store: the rows the round saw come back as they were,
 * so the review allows the same round on the same budget.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { ReviewHistory, Store } from "../../../src/core/store.ts";
import type { ReviewCase } from "../../../src/eval/review.ts";
import { restoreCase } from "../../../src/eval/review-run.ts";
import { allowanceFor } from "../../../src/gates/review/gate.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = "A-1";
const BASE = "b".repeat(40);
const TREE = "c".repeat(40);
const FIXED = "d".repeat(40);
const PLANTED = "e".repeat(40);

function open(path: string, clock: FakeClock): Store {
  const s = Store.open(path, clock);
  if (!s.ok) throw new Error(s.error.kind);
  return s.value;
}

const FINDING = {
  id: "F1",
  severity: "major",
  file: "src/a.ts",
  line: 2,
  problem: "wrong",
  fix: "fix it",
  criterion_ref: "C1",
  decided_ref: null,
  prior_ref: null,
  caused_by_fix: false,
  unrequested_edit: false,
  evidence: null,
  also: [],
  disposition: "blocking",
};

/** The history rows of the card in a store, read as the extractor reads them. */
function historyOf(path: string): ReviewHistory {
  const db = new Database(path, { readonly: true });
  try {
    const all = (table: string) =>
      db.query(`SELECT * FROM ${table} WHERE card_id = ? ORDER BY rowid`).all(CARD);
    return ReviewHistory.parse({
      review_verdicts: all("review_verdicts"),
      finding_replies: all("finding_replies"),
      review_budget: db.query("SELECT * FROM review_budgets WHERE card_id = ?").get(CARD),
      verifications: all("verifications"),
    });
  } finally {
    db.close();
  }
}

/** A verification row of the card at `tree`. */
function verify(s: Store, tree: string) {
  s.putVerification(
    {
      card_id: CardId.parse(CARD),
      base_commit: BASE,
      tree_id: tree,
      passed: true,
      verified_at: 500,
      result: { passed: true },
    },
    "static",
  );
}

/**
 * A source store where round 1 failed at TREE, the Engineer replied `fixed`, and round 2 at
 * FIXED is the case (at 2000). Later, `devd ship` rebased the card and two calls had no verdict.
 */
function source(): { path: string; c: ReviewCase } {
  const clock = new FakeClock(1_000);
  const path = join(tempDir("devd-review-restore-"), "devd.db");
  const s = open(path, clock);
  verify(s, TREE);
  s.recordReviewVerdict({
    card_id: CARD,
    base_commit: BASE,
    head_tree: TREE,
    round: 1,
    verdict: "FAIL",
    findings: JSON.stringify([FINDING]),
  });
  clock.advance(10);
  const replied = s.recordFindingReply({
    card: CARD,
    finding: "F1",
    kind: "fixed",
    ref: "abc1234",
    reason: null,
    expected_row: 1,
  });
  if (replied.kind !== "recorded") throw new Error(replied.why);
  verify(s, FIXED);
  clock.advance(5_000);
  s.markRebased(CARD);
  s.recordNoVerdictAttempt(CARD);
  s.recordNoVerdictAttempt(CARD);
  s.close();
  const c: ReviewCase = {
    name: "fix-A-1",
    kind: "fix-round",
    repo: "/repos/demo",
    base_commit: BASE,
    head_tree: FIXED,
    round_at: 2_000,
    card: { id: CARD, title: "t", description: "d" },
    restore: historyOf(path),
  };
  return { path, c };
}

/** A new scratch store and its path. */
function scratch(): { s: Store; path: string } {
  const path = join(tempDir("devd-review-scratch-"), "devd.db");
  return { s: open(path, new FakeClock(9_000)), path };
}

describe("restoreCase", () => {
  test("the source budget was rebased after the round and has two no-verdict attempts", () => {
    const { c } = source();
    expect(c.restore.review_budget?.rebased_at).toBe(6_010);
    expect(c.restore.review_budget?.no_verdict_attempts).toBe(2);
  });

  test("the rows come back as they were; the budget has no later rebase and no attempts", async () => {
    const { c } = source();
    const { s, path } = scratch();
    expect(await restoreCase(s, c, c.head_tree)).toEqual({ ok: true, value: undefined });
    const allowed = await allowanceFor(s, CARD, BASE);
    s.close();
    const budget = c.restore.review_budget;
    if (budget === null) throw new Error("no budget");
    expect(historyOf(path)).toEqual({
      ...c.restore,
      review_budget: { ...budget, rebased_at: null, no_verdict_attempts: 0 },
    });
    // Round 2 on the fix budget, as when the round ran; not a rebase review.
    expect(allowed).toEqual({ refusal: null, budget: "normal", used: 1, cap: 9 });
  });

  test("a rebase before the round is kept", async () => {
    const { c } = source();
    const budget = c.restore.review_budget;
    if (budget === null) throw new Error("no budget");
    const early: ReviewCase = { ...c, round_at: 7_000 };
    const { s, path } = scratch();
    await restoreCase(s, early, c.head_tree);
    const allowed = await allowanceFor(s, CARD, BASE);
    s.close();
    expect(historyOf(path).review_budget?.rebased_at).toBe(budget.rebased_at);
    expect(allowed.budget).toBe("rebase");
  });

  test("a round past the cap is allowed: the cap is raised to it", async () => {
    const { c } = source();
    const rows: ReviewHistory["review_verdicts"] = Array.from(
      { length: 9 },
      (_, i): ReviewHistory["review_verdicts"][number] => ({
        id: i + 1,
        card_id: CARD,
        base_commit: BASE,
        head_tree: TREE,
        round: i + 1,
        verdict: "FAIL",
        findings: "[]",
        at: 1_000 + i,
        rebase_review: 0,
        carried_from_tree: null,
        carried_from_id: null,
        review_tool: null,
        review_model: null,
        review_model_version: null,
        review_input_tokens: null,
        review_output_tokens: null,
      }),
    );
    const full: ReviewCase = {
      ...c,
      restore: { ...c.restore, review_verdicts: rows, finding_replies: [], review_budget: null },
    };
    const { s } = scratch();
    expect((await allowanceFor(s, CARD, BASE)).refusal).toBeNull();
    await restoreCase(s, full, c.head_tree);
    const allowed = await allowanceFor(s, CARD, BASE);
    s.close();
    expect(allowed).toMatchObject({ refusal: null, used: 9, cap: 10 });
  });

  test("a planted case gets the verification rows at its planted tree too", async () => {
    const { c } = source();
    const planted: ReviewCase = {
      ...c,
      name: "clean-A-1-planted",
      kind: "planted",
      restore: {
        review_verdicts: [],
        finding_replies: [],
        review_budget: null,
        verifications: c.restore.verifications.filter((v) => v.tree_id === FIXED),
      },
      defect: {
        file: "src/a.ts",
        line: 2,
        operator: "flip",
        before: "a",
        after: "b",
        twin: "clean-A-1",
      },
    };
    const { s, path } = scratch();
    await restoreCase(s, planted, PLANTED);
    s.close();
    const trees = historyOf(path).verifications.map((v) => v.tree_id);
    expect(trees.sort()).toEqual([FIXED, PLANTED]);
  });

  test("rows of another card and a card that has rows are refused, with nothing written", () => {
    const { c } = source();
    const { s, path } = scratch();
    const other = s.restoreReviewHistory("B-2", c.restore);
    expect(other.ok).toBe(false);
    expect(s.restoreReviewHistory(CARD, c.restore).ok).toBe(true);
    const again = s.restoreReviewHistory(CARD, c.restore);
    s.close();
    expect(again.ok).toBe(false);
    expect(historyOf(path).review_verdicts).toHaveLength(1);
  });
});
