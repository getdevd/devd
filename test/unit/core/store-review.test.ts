import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import {
  type FindingReplyKind,
  LATEST_SCHEMA_VERSION,
  MIGRATIONS,
  Store,
} from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

function openOrThrow(path: string): Store {
  const res = Store.open(path, new FakeClock(5_000));
  if (!res.ok) throw new Error(res.error.kind);
  return res.value;
}

const CARD = "A-1";
const BASE = "1111111111111111111111111111111111111111";
const TREE = "2222222222222222222222222222222222222222";

function verdict(kind: "PASS" | "FAIL", key = { card: CARD, base: BASE, tree: TREE }) {
  return {
    card_id: key.card,
    base_commit: key.base,
    head_tree: key.tree,
    round: 1,
    verdict: kind,
    findings: "[]",
  };
}

describe("review verdict identity", () => {
  test("a stored PASS survives a reopen and is found only for the exact card, base commit and HEAD tree", () => {
    const path = join(tempDir(), "devd.db");
    const first = openOrThrow(path);
    first.recordReviewVerdict(verdict("PASS"));
    first.close();

    const store = openOrThrow(path);
    expect(store.reviewPassed(CARD, BASE, TREE)).toBe(true);
    expect(store.latestReviewVerdict(CARD, BASE, TREE)).toMatchObject({
      card_id: CARD,
      base_commit: BASE,
      head_tree: TREE,
      verdict: "PASS",
      at: 5_000,
    });
    expect(store.reviewPassed("A-2", BASE, TREE)).toBe(false);
    expect(store.reviewPassed(CARD, "3333333333333333333333333333333333333333", TREE)).toBe(false);
    expect(store.reviewPassed(CARD, BASE, "4444444444444444444444444444444444444444")).toBe(false);
    expect(store.latestReviewVerdict("A-2", BASE, TREE)).toBeNull();
    store.close();
  });

  test("a later FAIL for the same tuple leaves no usable PASS", () => {
    const path = join(tempDir(), "devd.db");
    const store = openOrThrow(path);
    store.recordReviewVerdict(verdict("PASS"));
    store.recordReviewVerdict(verdict("FAIL"));
    store.close();
    const reopened = openOrThrow(path);
    expect(reopened.reviewPassed(CARD, BASE, TREE)).toBe(false);
    expect(reopened.latestReviewVerdict(CARD, BASE, TREE)?.verdict).toBe("FAIL");
    reopened.close();
  });
});

describe("reviewVerdictsForCard", () => {
  test("returns the card's own rows in id order, skips carried rows, and is empty for an unknown card", () => {
    const store = openOrThrow(join(tempDir(), "devd.db"));
    store.recordReviewVerdict({ ...verdict("FAIL"), findings: '["a"]' });
    store.recordReviewVerdict(verdict("PASS"));
    store.recordReviewVerdict({ ...verdict("FAIL", { card: "A-2", base: BASE, tree: TREE }) });
    expect(store.carryReview(CARD, { base: BASE, tree: TREE }, { base: BASE, tree: "t9" })).toBe(
      true,
    );
    const rows = store.reviewVerdictsForCard(CARD);
    expect(rows.map((r) => r.verdict)).toEqual(["FAIL", "PASS"]);
    expect(rows[0]?.id).toBeLessThan(rows[1]?.id ?? 0);
    expect(rows.every((r) => r.carried_from_tree === null)).toBe(true);
    expect(store.reviewVerdictsForCard("nope")).toEqual([]);
    store.close();
  });
});

describe("waiveFinding", () => {
  const finding = (id: string, severity: string, disposition = "blocking") => ({
    id,
    severity,
    file: "a.ts",
    line: 1,
    problem: "p",
    fix: "f",
    disposition,
  });
  const waive = (store: Store, id: string, over: Record<string, unknown> = {}) =>
    store.waiveFinding({
      card: CARD,
      finding: id,
      reason: "ruled on",
      caller_role: "tl",
      session_id: null,
      ...over,
    });
  function stuck() {
    const store = openOrThrow(join(tempDir(), "devd.db"));
    store.recordReviewVerdict({
      ...verdict("FAIL"),
      findings: JSON.stringify([
        finding("F1", "blocker"),
        finding("F2", "blocker"),
        finding("F3", "minor"),
      ]),
    });
    return store;
  }

  test("stores a row, refuses a second waiver of the id and lists rows in id order", () => {
    const store = stuck();
    expect(waive(store, "F1")).toEqual({ kind: "waived", passed: null });
    expect(waive(store, "F1")).toMatchObject({ kind: "refused" });
    expect(waive(store, "F3")).toEqual({ kind: "waived", passed: null });
    const rows = store.findingWaiversForCard(CARD);
    expect(rows.map((r) => r.finding_id)).toEqual(["F1", "F3"]);
    expect(rows[0]).toMatchObject({ by: "tl", session_id: null, reason: "ruled on" });
    expect(store.findingWaiversForCard("nope")).toEqual([]);
    store.close();
  });

  test("the last blocking finding adds a PASS row that is no round", () => {
    const store = stuck();
    waive(store, "F1");
    expect(waive(store, "F2", { caller_role: null })).toEqual({
      kind: "waived",
      passed: { base_commit: BASE, head_tree: TREE },
    });
    expect(store.reviewPassed(CARD, BASE, TREE)).toBe(true);
    expect(store.reviewBudget(CARD).rounds_used).toBe(1);
    expect(store.reviewVerdictsForCard(CARD)).toHaveLength(1);
    const pass = store.latestReviewVerdict(CARD, BASE, TREE);
    expect(pass?.carried_from_tree).toBe(TREE);
    const kinds = JSON.parse(pass?.findings ?? "[]").map(
      (f: { id: string; disposition: string }) => `${f.id}:${f.disposition}`,
    );
    expect(kinds).toEqual(["F1:waived", "F2:waived", "F3:blocking"]);
    expect(store.eventsOfKind("review.waived-pass")).toHaveLength(1);
    expect(store.findingWaiversForCard(CARD).map((w) => w.by)).toEqual(["tl", "owner"]);
    store.close();
  });

  test("an Engineer, a blank or long reason and an unknown or decided id are refused and change nothing", () => {
    const store = openOrThrow(join(tempDir(), "devd.db"));
    store.recordReviewVerdict({
      ...verdict("FAIL"),
      findings: JSON.stringify([finding("F1", "major"), finding("F2", "major", "decided")]),
    });
    const refusals = [
      waive(store, "F1", { caller_role: "engineer" }),
      waive(store, "F1", { reason: "  " }),
      waive(store, "F1", { reason: "x".repeat(501) }),
      waive(store, "F9"),
      waive(store, "F2"),
    ];
    for (const r of refusals) expect(r.kind).toBe("refused");
    expect(refusals[3]).toMatchObject({ why: expect.stringContaining("blocking: F1") });
    expect(store.findingWaiversForCard(CARD)).toEqual([]);
    expect(store.eventsOfKind("review.finding-waived")).toEqual([]);
    store.close();
  });
});

describe("recordReviewVerdict waivers_seen", () => {
  function withOneWaiver() {
    const store = openOrThrow(join(tempDir(), "devd.db"));
    store.recordReviewVerdict({
      ...verdict("FAIL"),
      findings: JSON.stringify([
        { id: "F1", severity: "blocker", file: "a.ts", line: 1, problem: "p", fix: "f" },
        { id: "F2", severity: "blocker", file: "a.ts", line: 2, problem: "p", fix: "f" },
      ]),
    });
    const waived = store.waiveFinding({
      card: CARD,
      finding: "F1",
      reason: "ruled on",
      caller_role: "tl",
      session_id: null,
    });
    expect(waived.kind).toBe("waived");
    return store;
  }

  test("a count that differs is refused with `waivers changed` and writes no row", () => {
    const store = withOneWaiver();
    const before = store.reviewBudget(CARD).rounds_used;
    expect(() => store.recordReviewVerdict({ ...verdict("FAIL"), waivers_seen: 0 })).toThrow(
      "waivers changed",
    );
    expect(store.reviewBudget(CARD).rounds_used).toBe(before);
    expect(store.reviewVerdictsForCard(CARD)).toHaveLength(1);
    store.close();
  });

  test("the count that matches is recorded, and so is a row with no count", () => {
    const store = withOneWaiver();
    expect(() =>
      store.recordReviewVerdict({ ...verdict("FAIL"), round: 2, waivers_seen: 1 }),
    ).not.toThrow();
    expect(() => store.recordReviewVerdict({ ...verdict("FAIL"), round: 3 })).not.toThrow();
    expect(store.reviewBudget(CARD).rounds_used).toBe(3);
    store.close();
  });
});

describe("finding replies", () => {
  const DISPUTED: FindingReplyKind = "disputed";
  const FINDING = {
    id: "F1",
    severity: "major",
    file: "a.ts",
    line: 1,
    problem: "p",
    fix: "f",
    disposition: "blocking",
  };
  const withFinding = () => {
    const store = openOrThrow(join(tempDir(), "devd.db"));
    store.recordReviewVerdict({ ...verdict("FAIL"), findings: JSON.stringify([FINDING]) });
    return store;
  };
  const input = (over: object = {}) => ({
    card: CARD,
    finding: "F1",
    kind: DISPUTED,
    ref: null,
    reason: "why",
    expected_row: 1,
    ...over,
  });

  test("a database one schema behind opens at the latest and keeps its rows", () => {
    const path = join(tempDir(), "d.db");
    const db = new Database(path, { create: true, strict: true });
    for (const m of MIGRATIONS.filter((m) => m.version <= 31)) db.run(m.sql);
    db.run("PRAGMA user_version = 31");
    db.run(
      `INSERT INTO review_verdicts (card_id, base_commit, head_tree, round, verdict, findings, at, rebase_review)
       VALUES ('A-1', 'b', 't', 1, 'FAIL', '[]', 1, 0)`,
    );
    db.close();
    const s = openOrThrow(path);
    expect(typeof s.findingRepliesForCard).toBe("function");
    expect(s.schemaVersion()).toBe(LATEST_SCHEMA_VERSION);
    expect(s.reviewVerdictsForCard("A-1")).toHaveLength(1);
    expect(s.findingRepliesForCard("A-1")).toEqual([]);
    s.close();
  });

  test("a row of each kind round-trips in id order", () => {
    const store = withFinding();
    expect(typeof store.recordFindingReply).toBe("function");
    const kinds = [
      input({ kind: "fixed", ref: "abc1234", reason: null }),
      input({ kind: "decided-by", ref: "D1", reason: null }),
      input(),
    ];
    for (const k of kinds) {
      expect(store.recordFindingReply(k)).toEqual({ kind: "recorded", after_row: 1 });
    }
    expect(
      store
        .findingRepliesForCard(CARD)
        .map((r) => [r.id, r.kind, r.ref, r.reason, r.after_row, r.at]),
    ).toEqual([
      [1, "fixed", "abc1234", null, 1, 5_000],
      [2, "decided-by", "D1", null, 1, 5_000],
      [3, "disputed", null, "why", 1, 5_000],
    ]);
    store.close();
  });

  test("the table refuses a kind outside the three", () => {
    const path = join(tempDir(), "d.db");
    openOrThrow(path).close();
    const db = new Database(path);
    expect(() =>
      db.run(
        "INSERT INTO finding_replies (card_id, finding_id, kind, after_row, at) VALUES ('A', 'F1', 'other', 0, 1)",
      ),
    ).toThrow();
    db.close();
  });

  test("a stale row id, an unknown finding and a mixed form are refused and write nothing", () => {
    const store = withFinding();
    expect(typeof store.recordFindingReply).toBe("function");
    expect(store.recordFindingReply(input({ expected_row: 0 }))).toEqual({
      kind: "refused",
      why: "a review ran since you read the findings; run the command again",
    });
    const unknown = store.recordFindingReply(input({ finding: "F9" }));
    expect(unknown).toMatchObject({ kind: "refused" });
    expect(JSON.stringify(unknown)).toContain("qualifying: F1");
    expect(() => store.recordFindingReply(input({ ref: "D1" }))).toThrow();
    expect(store.findingRepliesForCard(CARD)).toEqual([]);
    store.close();
  });
});
