/** The review report names each stored verdict's reviewer and the basis of a carried PASS. */
import { expect, test } from "bun:test";
import type { FindingWaiverRow, ReviewBudget, ReviewVerdictRow } from "../../../src/core/store.ts";

const BUDGET: ReviewBudget = {
  rounds_used: 1,
  no_verdict_attempts: 0,
  cap_raised_at: null,
  cap_extra: 0,
  rebase_cap_extra: 0,
  rebase_rounds_used: 0,
  rebased_at: null,
};

const row = (id: number, over: Partial<ReviewVerdictRow>): ReviewVerdictRow => ({
  id,
  card_id: "A-1",
  base_commit: "b".repeat(40),
  head_tree: "c".repeat(40),
  round: id,
  verdict: "PASS",
  findings: "[]",
  at: id,
  rebase_review: false,
  carried_from_tree: null,
  review_tool: "codex",
  review_model: "astra",
  review_model_version: "1",
  ...over,
});

const FROM = "c".repeat(40);
const TO = "d".repeat(40);

test("a carried PASS is listed with its source and destination tree and the original reviewer and verdict", async () => {
  const mod = await import("../../../src/gates/review/report.ts");
  const carried = row(2, {
    head_tree: TO,
    carried_from_tree: FROM,
    carried_from_id: 1,
    review_tool: null,
  });
  // HQ's own-rows read leaves the carried row out, so it arrives separately.
  const report = mod.capReport("A-1", [row(1, {})], [], [], [], BUDGET, [carried]);
  expect(report.reviews).toBe(1);
  expect(
    report.records?.map((r) => [r.id, r.verdict, r.reviewer, r.head_tree, r.carried_from_tree]),
  ).toEqual([
    [1, "PASS", "codex astra 1", FROM, null],
    [2, "PASS", "codex astra 1", TO, FROM],
  ]);
  expect(report.records?.[1]).toMatchObject({ original_review: 1, original_verdict: "PASS" });
  const text = mod.reportText(report);
  expect(text).toContain("review 1 PASS by codex astra 1");
  expect(text).toContain(
    `review 2 PASS by codex astra 1 carried from tree ${FROM} (review 1 PASS) to tree ${TO}`,
  );
});

const reviewer = (n: number) => ({ review_model: `reviewer-${n}` });

test("a carried PASS names the exact source row when two PASS rows share its tree", async () => {
  const mod = await import("../../../src/gates/review/report.ts");
  const rows = [
    row(1, { base_commit: "1".repeat(40), ...reviewer(1) }),
    row(2, { base_commit: "2".repeat(40), ...reviewer(2) }),
  ];
  const carried = row(3, {
    head_tree: TO,
    carried_from_tree: FROM,
    carried_from_id: 2,
    review_tool: null,
    review_model: null,
  });
  const report = mod.capReport("A-1", rows, [], [], [], BUDGET, [carried]);
  expect(report.records?.[2]).toMatchObject({ reviewer: "codex reviewer-2 1", original_review: 2 });
  expect(report.reviews).toBe(2);
});

test("a chained carry resolves to the review that gave the verdict", async () => {
  const mod = await import("../../../src/gates/review/report.ts");
  const carry = (id: number, tree: string, from: string, fromId: number) =>
    row(id, {
      head_tree: tree,
      carried_from_tree: from,
      carried_from_id: fromId,
      review_tool: null,
    });
  const report = mod.capReport("A-1", [row(1, reviewer(1))], [], [], [], BUDGET, [
    carry(2, TO, FROM, 1),
    carry(3, "e".repeat(40), TO, 2),
  ]);
  expect(report.records?.[2]).toMatchObject({ reviewer: "codex reviewer-1 1", original_review: 1 });
});

test("a carried row stored before the source id was kept is resolved only when unambiguous", async () => {
  const mod = await import("../../../src/gates/review/report.ts");
  const legacy = row(3, { head_tree: TO, carried_from_tree: FROM, review_tool: null });
  const one = mod.capReport("A-1", [row(1, reviewer(1))], [], [], [], BUDGET, [legacy]);
  expect(one.records?.[1]).toMatchObject({ reviewer: "codex reviewer-1 1", original_review: 1 });
  const two = mod.capReport("A-1", [row(1, reviewer(1)), row(2, reviewer(2))], [], [], [], BUDGET, [
    legacy,
  ]);
  expect(two.records?.[2]).toMatchObject({
    reviewer: null,
    original_review: null,
    original_verdict: null,
  });
  expect(mod.reportText(two)).toContain(`review 3 PASS by unknown carried from tree ${FROM}`);
});

test("a carried PASS whose source row is gone is listed with no reviewer, not dropped", async () => {
  const mod = await import("../../../src/gates/review/report.ts");
  const report = mod.capReport("A-1", [], [], [], [], BUDGET, [
    row(2, { head_tree: TO, carried_from_tree: FROM, review_tool: null }),
  ]);
  expect(report.reviews).toBe(0);
  expect(report.records?.[0]).toMatchObject({
    reviewer: null,
    original_review: null,
    original_verdict: null,
  });
});

const WAIVED_FINDINGS = JSON.stringify([{ id: "F1", severity: "major", disposition: "waived" }]);

const waiver = (at: number): FindingWaiverRow => ({
  id: 1,
  card_id: "A-1",
  finding_id: "F1",
  reason: "the helper is covered by the card",
  by: "owner",
  session_id: null,
  at,
});

/** An older PASS of the tree under one base, then a FAIL of the same tree under another, then its waiver PASS. */
const waivedRows = (waiverRow: Partial<ReviewVerdictRow>) => [
  row(1, { base_commit: "1".repeat(40), review_model: "independent-pass" }),
  row(2, { base_commit: "2".repeat(40), verdict: "FAIL", review_model: "failing-reviewer" }),
  row(3, {
    base_commit: "2".repeat(40),
    carried_from_tree: FROM,
    findings: WAIVED_FINDINGS,
    review_tool: null,
    review_model: null,
    review_model_version: null,
    ...waiverRow,
  }),
];

test("a waiver PASS is shown as a waiver of the FAIL, never as a PASS by that reviewer", async () => {
  const mod = await import("../../../src/gates/review/report.ts");
  const rows = waivedRows({ carried_from_id: 2 });
  const report = mod.capReport("A-1", rows.slice(0, 2), [], [waiver(3)], [], BUDGET, rows.slice(2));
  expect(report.records?.[2]).toMatchObject({
    verdict: "PASS",
    reviewer: null,
    original_review: 2,
    original_verdict: "FAIL",
    original_reviewer: "codex failing-reviewer 1",
    waiver: [{ finding: "F1", by: "owner", reason: "the helper is covered by the card" }],
  });
  const line =
    mod
      .reportText(report)
      .split("\n")
      .find((l) => l.startsWith("review 3")) ?? "";
  expect(line).toContain(
    "by waiver (F1 owner: the helper is covered by the card) of review 2 FAIL",
  );
  expect(line).toContain("reviewed by codex failing-reviewer 1");
  expect(line).not.toContain("PASS by codex");
});

test("a waiver row stored before the source id was kept is not credited to an older independent PASS", async () => {
  const mod = await import("../../../src/gates/review/report.ts");
  const rows = waivedRows({});
  const report = mod.capReport("A-1", rows.slice(0, 2), [], [waiver(3)], [], BUDGET, rows.slice(2));
  const record = report.records?.[2];
  expect(record).toMatchObject({ reviewer: null, original_review: 2, original_verdict: "FAIL" });
  expect(record?.original_reviewer).toBe("codex failing-reviewer 1");
  expect(JSON.stringify(record)).not.toContain("independent-pass");
});

test("a legacy waiver PASS whose failed row is missing keeps its saved waiver and names no unrelated PASS", async () => {
  const mod = await import("../../../src/gates/review/report.ts");
  const independent = row(1, { base_commit: "1".repeat(40), review_model: "independent-pass" });
  const waived = row(5, {
    base_commit: "2".repeat(40),
    carried_from_tree: FROM,
    findings: WAIVED_FINDINGS,
    review_tool: null,
    review_model: null,
    review_model_version: null,
  });
  const report = mod.capReport("A-1", [independent], [], [waiver(5)], [], BUDGET, [waived]);
  expect(report.records?.[1]).toMatchObject({
    reviewer: null,
    original_review: null,
    original_verdict: null,
    original_reviewer: null,
    waiver: [{ finding: "F1", by: "owner", reason: "the helper is covered by the card" }],
  });
  expect(JSON.stringify(report.records?.[1])).not.toContain("independent-pass");
  const line =
    mod
      .reportText(report)
      .split("\n")
      .find((l) => l.startsWith("review 5")) ?? "";
  expect(line).toContain(
    "by waiver (F1 owner: the helper is covered by the card) of a review whose record is missing",
  );
  expect(line).not.toContain("independent-pass");
});

test("a rebase of a waived PASS shows the waiver, its source FAIL and the prior and destination trees", async () => {
  const mod = await import("../../../src/gates/review/report.ts");
  const rows = waivedRows({ carried_from_id: 2 });
  const rebased = row(4, {
    base_commit: "3".repeat(40),
    head_tree: TO,
    carried_from_tree: FROM,
    carried_from_id: 3,
    findings: WAIVED_FINDINGS,
    review_tool: null,
    review_model: null,
    review_model_version: null,
  });
  const report = mod.capReport(
    "A-1",
    rows.slice(0, 2),
    [],
    [waiver(3)],
    [],
    BUDGET,
    [rows[2], rebased].flatMap((x) => (x === undefined ? [] : [x])),
  );
  expect(report.records?.[3]).toMatchObject({
    reviewer: null,
    original_review: 2,
    original_verdict: "FAIL",
    waiver_review: 3,
    waiver: [{ finding: "F1", by: "owner" }],
  });
  const line =
    mod
      .reportText(report)
      .split("\n")
      .find((l) => l.startsWith("review 4")) ?? "";
  expect(line).toContain(`carried from tree ${FROM} to tree ${TO} from waived review 3`);
  expect(line).toContain("of review 2 FAIL, reviewed by codex failing-reviewer 1");
});

test("a waiver PASS with a missing failed row, carried to a new tree, keeps its saved waiver and an unknown reviewer", async () => {
  const mod = await import("../../../src/gates/review/report.ts");
  const independent = row(1, { base_commit: "1".repeat(40), review_model: "independent-pass" });
  const none = { review_tool: null, review_model: null, review_model_version: null };
  const legacyWaiver = row(5, {
    base_commit: "2".repeat(40),
    carried_from_tree: FROM,
    findings: WAIVED_FINDINGS,
    ...none,
  });
  const moved = row(6, {
    base_commit: "3".repeat(40),
    head_tree: TO,
    carried_from_tree: FROM,
    findings: WAIVED_FINDINGS,
    ...none,
  });
  const report = mod.capReport("A-1", [independent], [], [waiver(5)], [], BUDGET, [
    legacyWaiver,
    moved,
  ]);
  expect(report.records?.[2]).toMatchObject({
    id: 6,
    reviewer: null,
    original_review: null,
    original_reviewer: null,
    waiver: [{ finding: "F1", by: "owner", reason: "the helper is covered by the card" }],
  });
  const line =
    mod
      .reportText(report)
      .split("\n")
      .find((l) => l.startsWith("review 6")) ?? "";
  expect(line).toContain("a review whose record is missing");
  expect(line).toContain(`carried from tree ${FROM} to tree ${TO}`);
  expect(line).not.toContain("independent-pass");
});

test("a waiver PASS lists the waiver of each finding it marks waived, with its own actor and reason", async () => {
  const mod = await import("../../../src/gates/review/report.ts");
  const two = JSON.stringify([
    { id: "F1", severity: "major", disposition: "waived" },
    { id: "F2", severity: "major", disposition: "waived" },
  ]);
  const w = (
    id: number,
    finding: string,
    by: string,
    reason: string,
    at: number,
  ): FindingWaiverRow => ({
    ...waiver(at),
    id,
    finding_id: finding,
    by,
    reason,
  });
  const rows = waivedRows({ carried_from_id: 2, findings: two });
  const report = mod.capReport(
    "A-1",
    rows.slice(0, 2),
    [],
    [
      // F1 was waived before the failed review, F2 after it; F99 belongs to no finding of this PASS.
      w(1, "F1", "owner", "covered by the card", 1),
      w(2, "F2", "tl", "a test covers it", 3),
      w(3, "F99", "unrelated-owner", "another card", 3),
    ],
    [],
    BUDGET,
    rows.slice(2),
  );
  expect(report.records?.[2]?.waiver).toEqual([
    { finding: "F1", by: "owner", reason: "covered by the card" },
    { finding: "F2", by: "tl", reason: "a test covers it" },
  ]);
  const line =
    mod
      .reportText(report)
      .split("\n")
      .find((l) => l.startsWith("review 3")) ?? "";
  expect(line).toContain("F1 owner: covered by the card; F2 tl: a test covers it");
  expect(line).not.toContain("F99");
});

test("the store lists carried rows apart from the review rounds it counts", async () => {
  const { Store } = await import("../../../src/core/store.ts");
  const { FakeClock } = await import("../../../src/core/clock.ts");
  const { tempDir } = await import("../../helpers/tmp.ts");
  const { join } = await import("node:path");
  const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(1_000));
  if (!opened.ok) throw new Error("store did not open");
  const store = opened.value;
  const base = "b".repeat(40);
  store.recordReviewVerdict({
    card_id: "A-1",
    base_commit: base,
    head_tree: FROM,
    round: 1,
    verdict: "PASS",
    findings: "[]",
    rebase_review: false,
    call: { tool: "codex", model: "astra", model_version: "1", input_tokens: 1, output_tokens: 1 },
  });
  expect(typeof store.carriedVerdictsForCard).toBe("function");
  // The same tree passed again under another base: the carry must name the row of its own key.
  const second = "f".repeat(40);
  store.recordReviewVerdict({
    card_id: "A-1",
    base_commit: second,
    head_tree: FROM,
    round: 2,
    verdict: "PASS",
    findings: "[]",
    rebase_review: false,
    call: { tool: "codex", model: "other", model_version: "1", input_tokens: 1, output_tokens: 1 },
  });
  const ids = store.reviewVerdictsForCard("A-1").map((r) => r.id);
  expect(store.carryReview("A-1", { base, tree: FROM }, { base: "e".repeat(40), tree: TO })).toBe(
    true,
  );
  expect(store.reviewVerdictsForCard("A-1").map((r) => r.id)).toEqual(ids);
  expect(
    store
      .carriedVerdictsForCard("A-1")
      .map((r) => [r.head_tree, r.carried_from_tree, r.carried_from_id]),
  ).toEqual([[TO, FROM, ids[0]]]);
  store.close();
});
