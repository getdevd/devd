/**
 * Outcome history kept as events: every pmv verdict, spec-review round, code-review round
 * and waiver appends an event in the transaction of its row.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = "MOX-1";
const BASE = "b".repeat(40);
const TREE = "c".repeat(40);
const TREE2 = "d".repeat(40);
const FINDING = {
  id: "F1",
  severity: "blocker",
  file: "a.ts",
  line: 1,
  problem: "p",
  fix: "f",
  disposition: "blocking",
};

const PMV_CARD = CardId.parse("A-1");
const PMV_SHA = "a".repeat(40);

function rig() {
  const dbPath = join(tempDir(), "devd.db");
  const opened = Store.open(dbPath, new FakeClock(1_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const raw = new Database(dbPath);
  /** Makes an insert into `table` (optionally for one event kind) throw. */
  const breakInsert = (table: string, kind?: string) =>
    raw.run(
      `CREATE TRIGGER boom BEFORE INSERT ON ${table}
       ${kind === undefined ? "" : `WHEN NEW.kind = '${kind}'`}
       BEGIN SELECT RAISE(ABORT, 'boom'); END`,
    );
  return { store, breakInsert };
}

const verdictRow = (round: number, verdict: "PASS" | "FAIL", tree = TREE) => ({
  card_id: CARD,
  base_commit: BASE,
  head_tree: tree,
  round,
  verdict,
  findings: JSON.stringify(verdict === "FAIL" ? [FINDING] : []),
});
const specRow = (round: number, verdict: "PASS" | "FAIL") => ({
  card_id: CARD,
  round,
  verdict,
  reply: "r",
  draft_sha256: "s",
  draft: "d",
});
const data = (s: Store, kind: string) => s.eventsOfKind(kind).map((e) => e.data);

describe("each review_verdicts write path", () => {
  const result = (s: Store) => data(s, "review.verdict");

  test("recordReviewVerdict appends one event with card, round and result", () => {
    const { store } = rig();
    store.recordReviewVerdict(verdictRow(1, "FAIL"));
    expect(result(store)).toEqual([
      { card: CARD, round: 1, result: "FAIL", head: TREE, writer: "src/core/store.ts" },
    ]);
    expect(store.reviewVerdictsForCard(CARD)).toHaveLength(1);
  });

  test("the waived PASS of waiveFinding appends one review.verdict event", () => {
    const { store } = rig();
    store.recordReviewVerdict(verdictRow(1, "FAIL"));
    const res = store.waiveFinding({
      card: CARD,
      finding: "F1",
      reason: "ok",
      session_id: null,
      caller_role: null,
    });
    expect(res.kind).toBe("waived");
    expect(result(store)).toEqual([
      { card: CARD, round: 1, result: "FAIL", head: TREE, writer: "src/core/store.ts" },
      { card: CARD, round: 1, result: "PASS", head: TREE, writer: "src/core/store.ts" },
    ]);
    expect(data(store, "review.finding-waived")).toEqual([
      {
        card: CARD,
        finding: "F1",
        reason: "ok",
        by: "owner",
        outcome: "waived",
        writer: "src/core/store.ts",
      },
    ]);
    expect(store.findingWaiversForCard(CARD)).toHaveLength(1);
  });

  test("carryReview appends one event with card, round and result", () => {
    const { store } = rig();
    store.recordReviewVerdict(verdictRow(2, "PASS"));
    store.carryReview(CARD, { base: BASE, tree: TREE }, { base: BASE, tree: TREE2 });
    expect(result(store).at(-1)).toEqual({
      card: CARD,
      round: 2,
      result: "PASS",
      head: TREE2,
      carried: true,
      writer: "src/core/store.ts",
    });
    expect(result(store)).toHaveLength(2);
    expect(store.latestReviewVerdict(CARD, BASE, TREE2)?.carried_from_tree).toBe(TREE);
  });
});

describe("spec-review rounds", () => {
  test("a round appends an event; a repeat with another result appends a second and keeps the row", () => {
    const { store } = rig();
    expect(store.addSpecReview(specRow(1, "FAIL"))).toBe(true);
    expect(store.addSpecReview(specRow(1, "PASS"))).toBe(false);
    expect(data(store, "spec.review")).toEqual([
      { card: CARD, round: 1, result: "FAIL", stored: true, writer: "src/core/store.ts" },
      { card: CARD, round: 1, result: "PASS", stored: false, writer: "src/core/store.ts" },
    ]);
    expect(store.specReviewsForCard(CARD).map((r) => r.verdict)).toEqual(["FAIL"]);
  });
});

describe("one transaction", () => {
  type Case = {
    name: string;
    kind: string;
    seed: (s: Store) => void;
    write: (s: Store) => void;
    rows: (s: Store) => unknown;
  };
  const cases: Case[] = [
    {
      name: "recordReviewVerdict",
      kind: "review.verdict",
      seed: (s) => s.recordReviewVerdict(verdictRow(1, "FAIL")),
      write: (s) => s.recordReviewVerdict(verdictRow(2, "FAIL")),
      rows: (s) => s.reviewVerdictsForCard(CARD).length,
    },
    {
      name: "carryReview",
      kind: "review.verdict",
      seed: (s) => s.recordReviewVerdict(verdictRow(1, "PASS")),
      write: (s) => {
        s.carryReview(CARD, { base: BASE, tree: TREE }, { base: BASE, tree: TREE2 });
      },
      rows: (s) => s.latestReviewVerdict(CARD, BASE, TREE2),
    },
    {
      name: "waiveFinding",
      kind: "review.finding-waived",
      seed: (s) => s.recordReviewVerdict(verdictRow(1, "FAIL")),
      write: (s) => {
        s.waiveFinding({
          card: CARD,
          finding: "F1",
          reason: "ok",
          session_id: null,
          caller_role: null,
        });
      },
      rows: (s) => [s.findingWaiversForCard(CARD), s.reviewVerdictsForCard(CARD)],
    },
    {
      name: "addSpecReview",
      kind: "spec.review",
      seed: () => {},
      write: (s) => {
        s.addSpecReview(specRow(1, "FAIL"));
      },
      rows: (s) => s.specReviewsForCard(CARD),
    },
  ];
  for (const c of cases) {
    test(`${c.name}: a failed event append leaves no row and no new event`, () => {
      const { store, breakInsert } = rig();
      c.seed(store);
      const before = { rows: c.rows(store), events: store.listEvents() };
      breakInsert("events", c.kind);
      expect(() => c.write(store)).toThrow("boom");
      expect(c.rows(store)).toEqual(before.rows);
      expect(store.listEvents()).toEqual(before.events);
    });
  }

  const tables: [string, string, string][] = [
    ["recordReviewVerdict", "review_verdicts", "review.verdict"],
    ["carryReview", "review_verdicts", "review.verdict"],
    ["waiveFinding", "finding_waivers", "review.finding-waived"],
    ["addSpecReview", "spec_reviews", "spec.review"],
  ];
  for (const [name, table] of tables) {
    test(`${name}: a failed outcome write appends no event`, () => {
      const { store, breakInsert } = rig();
      const c = cases.find((x) => x.name === name);
      if (c === undefined) throw new Error(name);
      c.seed(store);
      const before = { rows: c.rows(store), events: store.listEvents() };
      // The carried row is a review_verdicts insert too; only the seed ran before the trap.
      breakInsert(table);
      expect(() => c.write(store)).toThrow("boom");
      expect(c.rows(store)).toEqual(before.rows);
      expect(store.listEvents()).toEqual(before.events);
    });
  }

  const waiverParts: [string, string, string | undefined][] = [
    ["its waived PASS row", "review_verdicts", undefined],
    ["its waived PASS event", "events", "review.verdict"],
  ];
  for (const [what, table, kind] of waiverParts) {
    test(`waiveFinding: a failed write of ${what} undoes the waiver row and its event`, () => {
      const { store, breakInsert } = rig();
      store.recordReviewVerdict(verdictRow(1, "FAIL"));
      const before = {
        waivers: store.findingWaiversForCard(CARD),
        reviews: store.reviewVerdictsForCard(CARD),
        events: store.listEvents(),
      };
      breakInsert(table, kind);
      expect(() =>
        store.waiveFinding({
          card: CARD,
          finding: "F1",
          reason: "ok",
          session_id: null,
          caller_role: null,
        }),
      ).toThrow("boom");
      expect(store.findingWaiversForCard(CARD)).toEqual(before.waivers);
      expect(store.reviewVerdictsForCard(CARD)).toEqual(before.reviews);
      expect(store.listEvents()).toEqual(before.events);
    });
  }

  test("recordPmvVerdict: a failed event append keeps the prior verdict, a failed write adds no event", () => {
    const usage = {
      input_tokens: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      output_tokens: 0,
    };
    const row = (verdict: "PASS" | "FAIL") => ({
      card_id: PMV_CARD,
      commit_sha: PMV_SHA,
      verdict,
      criteria: "[]",
    });
    const traps: [string, string | undefined][] = [
      ["events", "pmv.verdict"],
      ["pmv_verdicts", undefined],
    ];
    for (const [table, kind] of traps) {
      const { store, breakInsert } = rig();
      store.recordPmvVerdict(row("FAIL"), usage);
      const events = store.listEvents();
      breakInsert(table, kind);
      expect(() => store.recordPmvVerdict(row("PASS"), usage)).toThrow("boom");
      expect(store.getPmvVerdict(PMV_CARD, PMV_SHA)?.verdict).toBe("FAIL");
      expect(store.listEvents()).toEqual(events);
    }
  });
});
