import { expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { renderContinuation } from "../../../src/sessions/resume-continuation.ts";

const card = CardId.parse("A-1");
const key = { baseCommit: "b".repeat(40), headTree: "c".repeat(40) };
const oldBase = "d".repeat(40);
const commit = "a".repeat(40);
const usage = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 };

test("continuation reads exact-key review and delivery facts deterministically", async () => {
  const opened = Store.open(":memory:", new FakeClock(100));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.saveCardText({
    card_id: LinearId.parse(card),
    connection: "one",
    title: "Title",
    description: "## Acceptance criteria\nC1 | kind: pre-merge | assert: Original criterion",
    saved_at: 1,
  });
  const review = (base: string, verdict: "PASS" | "FAIL", findings = "[]") =>
    store.recordReviewVerdict({
      card_id: card,
      base_commit: base,
      head_tree: key.headTree,
      round: 1,
      verdict,
      findings,
    });
  review(oldBase, "PASS");
  expect(await renderContinuation(card, store, key)).toContain(
    `Review: unknown; historical PASS at base ${oldBase}, tree ${key.headTree}; run devd review --card A-1`,
  );
  review(key.baseCommit, "PASS");
  expect(await renderContinuation(card, store, key)).toContain("Review: satisfied");
  review(
    key.baseCommit,
    "FAIL",
    JSON.stringify([
      { id: "Z", severity: "high" },
      { id: "A", severity: "low" },
      { severity: "low" },
    ]),
  );
  expect(
    store
      .reviewVerdictsForCard(card)
      .some((r) => r.verdict === "PASS" && r.base_commit === key.baseCommit),
  ).toBe(true);
  expect(store.reviewPassed(card, key.baseCommit, key.headTree)).toBe(false);
  store.insertSession({
    session_id: "s1",
    name: "eng:A-1",
    role: "engineer",
    card_id: card,
    project: null,
    machine: "hq",
    runtime: "fake",
    handle: "s1",
    cwd: "/repo",
    status: "gone",
    started_at: 1,
  });
  expect(store.markSessionResumed("s1")).toBe(true);
  store.recordAutoResume("s1", "message");
  store.recordWorktreeMissing("s1", 3, "missing", "missing");
  const admitted = store.admitVerify(card).admitted;
  if (admitted === null) throw new Error("fixture verify not admitted");
  store.settleVerify(card, admitted, true);
  store.setFirstPrompt("eng:A-1", "original");
  const before = {
    reviewBudget: store.reviewBudget(card),
    verifyBudget: store.verifyBudget(card),
    autoResumes: store.getSession("s1")?.auto_resumes,
    worktreeMissing: store.worktreeMissingCount("s1"),
    attempt: store.sessionAttempt("s1"),
    prompt: store.getFirstPrompt("eng:A-1"),
  };
  expect(store.getSession("s1")).toMatchObject({
    role: "engineer",
    card_id: card,
    auto_resumes: 1,
  });
  expect(before.attempt).toBeGreaterThan(0);
  expect(before.worktreeMissing).toBe(1);
  expect(before.verifyBudget.failures).toBe(1);
  expect(before.reviewBudget.rounds_used).toBe(3);
  const result = await renderContinuation(card, store, key);
  expect(result).toBe(await renderContinuation(card, store, key));
  expect(result).toContain("Review: unmet; findings: A, Z, unknown");
  expect(result).not.toContain("FL3x3");
  expect(result).toContain(
    "## Acceptance criteria\nC1 | kind: pre-merge | assert: Original criterion",
  );
  expect(result).toContain(
    "Verification: unknown (ship carry readiness unavailable); run devd verify --card A-1 --check .devd/check.json",
  );
  expect(result).toContain(
    "Full verification: unknown (ship carry readiness unavailable); run devd verify --full --card A-1",
  );
  expect(result).toContain("Delivery: unknown; the card has not landed");
  expect({
    reviewBudget: store.reviewBudget(card),
    verifyBudget: store.verifyBudget(card),
    autoResumes: store.getSession("s1")?.auto_resumes,
    worktreeMissing: store.worktreeMissingCount("s1"),
    attempt: store.sessionAttempt("s1"),
    prompt: store.getFirstPrompt("eng:A-1"),
  }).toEqual(before);
  store.recordMerge({ card_id: card, repo: "repo", merge_time: 1, card_class: "1-3" });
  store.recordLanding(card, commit);
  const landed = (await renderContinuation(card, store, key)).split("\n");
  expect(landed).toContain(`Landing: ${commit}`);
  expect(landed).toContain(
    "Delivery: unknown; devd verifies the landing once the landed environment shows its commit",
  );
  expect(landed).not.toContain("Landing: unknown; run devd ship A-1");
  store.recordPmvVerdict(
    {
      card_id: card,
      commit_sha: commit,
      verdict: "FAIL",
      criteria: JSON.stringify([{ n: 1, verdict: "FAIL" }]),
    },
    usage,
  );
  expect(await renderContinuation(card, store, key)).toContain("Delivery: incomplete");
  store.appendEvent("pmv.waived", {
    card,
    commit,
    criterion: 1,
    reason: "owner order",
    by: "owner",
    owner_order: true,
  });
  expect(await renderContinuation(card, store, key)).toContain("delivery complete");
  store.recordPmvVerdict(
    { card_id: card, commit_sha: commit, verdict: "PASS", criteria: "[]" },
    usage,
  );
  expect(await renderContinuation(card, store, key)).toContain("delivery complete");
  const verification = {
    card_id: card,
    base_commit: key.baseCommit,
    tree_id: key.headTree,
    passed: false,
    verified_at: 100,
    result: {},
  };
  store.putVerification(verification, "static");
  store.putVerification(verification, "full");
  const failed = await renderContinuation(card, store, key);
  expect(failed).toContain(
    "Verification: unmet; run devd verify --card A-1 --check .devd/check.json",
  );
  expect(failed).toContain("Full verification: unmet; run devd verify --full --card A-1");
  store.close();
});

test("unknown review key labels the latest recorded failure without claiming it is stale", async () => {
  const opened = Store.open(":memory:", new FakeClock(100));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.recordReviewVerdict({
    card_id: card,
    base_commit: key.baseCommit,
    head_tree: key.headTree,
    round: 1,
    verdict: "FAIL",
    findings: '[{"id":"F1"}]',
  });
  const text = await renderContinuation(card, store, null);
  expect(text).toContain(
    `Review: unknown; latest recorded FAIL at base ${key.baseCommit}, tree ${key.headTree}; findings: F1; run devd review --card A-1`,
  );
  expect(text).not.toContain("historical FAIL");
  store.close();
});
