import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunOutput } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { codexReviewerWith } from "../../../src/gates/review/codex.ts";
import { describeReviewError, runReview } from "../../../src/gates/review/gate.ts";
import type { Reviewer } from "../../../src/gates/review/reviewer.ts";
import { VerifyResult } from "../../../src/verify/verify.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { tempDir } from "../../helpers/tmp.ts";

const BASE = "a".repeat(40);
const TREE = "b".repeat(40);
const OLD_TREE = "c".repeat(40);

/** A one-file diff of exactly `chars` characters. */
function diffOf(chars: number): string {
  const head = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n";
  return `${head}+${"x".repeat(chars - head.length - 2)}\n`;
}

/** A store with a PASS verify for the change, and one earlier FAIL row on another tree. */
function storeWithPriorFail(problem: string) {
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const result = VerifyResult.parse({
    card_id: "A-1",
    base_commit: BASE,
    head_commit: BASE,
    tree_id: TREE,
    passed: true,
    error_code: null,
    detail: null,
    class: "fix_check",
    reason: null,
    fix_check: null,
    base_outcomes: null,
    head_outcomes: null,
    attempt: 1,
    duration_ms: 1,
    verified_at: 1,
  });
  store.putVerification(
    {
      card_id: CardId.parse("A-1"),
      base_commit: BASE,
      tree_id: TREE,
      passed: true,
      verified_at: 1,
      result,
    },
    "static",
  );
  store.recordReviewVerdict({
    card_id: "A-1",
    base_commit: BASE,
    head_tree: OLD_TREE,
    round: 1,
    verdict: "FAIL",
    findings: JSON.stringify([
      { severity: "major", file: "src/a.ts", line: 1, problem, fix: "change it" },
    ]),
  });
  return { clock, store };
}

describe("a review prompt over the limit with no file inlined", () => {
  test("is refused with its size and the limit; no reviewer call, attempt or row", async () => {
    const { clock, store } = storeWithPriorFail("P".repeat(150_000));
    const reviewer = new FakeReviewer(() => ok({ message: "", usage: null }));
    const rowsBefore = store.reviewVerdictsForCard("A-1");
    const budgetBefore = store.reviewBudget("A-1");
    const res = await runReview(
      { card: "A-1", repo: "/none", baseBranch: undefined },
      {
        store,
        clock,
        logger: new MemoryLogger(clock),
        reviewer,
        verifyResults: { find: () => null },
        lockDir: tempDir(),
        readCard: async () =>
          ok({
            id: "A-1",
            title: "t",
            description: "x\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: works\n",
          }),
        readChange: async () =>
          ok({
            baseCommit: BASE,
            headCommit: BASE,
            headTree: TREE,
            diff: diffOf(900_000),
            files: [],
            omitted: [],
          }),
      },
    );

    expect(reviewer.prompts).toHaveLength(0);
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error("the review was not refused");
    const text = describeReviewError(res.error);
    const chars = /the review prompt is (\d+) characters/.exec(text)?.[1];
    expect(Number(chars)).toBeGreaterThan(1_000_000);
    expect(text).toContain("over the limit of 900000");
    expect(text).toContain("split the card");
    expect(store.reviewVerdictsForCard("A-1")).toEqual(rowsBefore);
    expect(store.reviewBudget("A-1")).toEqual(budgetBefore);
    expect(store.eventsOfKind("review.call")).toHaveLength(0);
  });

  test("a prompt within the limit is sent, and review.call logs its size", async () => {
    const { clock, store } = storeWithPriorFail("short");
    const reviewer = new FakeReviewer(() =>
      ok({ message: JSON.stringify({ verdict: "PASS", findings: [] }), usage: null }),
    );
    await runReview(
      { card: "A-1", repo: "/none", baseBranch: undefined },
      {
        store,
        clock,
        logger: new MemoryLogger(clock),
        reviewer,
        verifyResults: { find: () => null },
        lockDir: tempDir(),
        readCard: async () =>
          ok({
            id: "A-1",
            title: "t",
            description: "x\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: works\n",
          }),
        readChange: async () =>
          ok({
            baseCommit: BASE,
            headCommit: BASE,
            headTree: TREE,
            diff: diffOf(700_000),
            files: Array.from({ length: 8 }, (_, i) => ({
              path: `src/f${i}.ts`,
              text: "f".repeat(60_000),
            })),
            omitted: [],
          }),
      },
    );
    const [sent] = reviewer.prompts;
    const call = store.eventsOfKind("review.call").at(-1);
    expect(sent?.length).toBeLessThanOrEqual(1_000_000);
    expect(call?.data.prompt_chars).toBe(sent?.length);
    expect(call?.data.budget_omitted).toBeGreaterThan(0);
    expect(call?.data.unbudgeted_chars).toBeGreaterThan(1_048_576);
  });
});

/** A codex reviewer whose process exits 1 with `stdout` and `stderr`. */
function failingCodex(clock: FakeClock, stdout: string, stderr: string): Reviewer {
  const out: RunOutput = {
    pid: 1,
    exitCode: 1,
    signal: null,
    timedOut: false,
    stdout,
    stderr,
    truncated: false,
    durationMs: 1,
  };
  return codexReviewerWith(async () => ok(out))({
    clock,
    logger: new MemoryLogger(clock),
    model: "latest",
    tool: "codex",
  });
}

/** One small review by `reviewer` of a store with a PASS verify. */
async function reviewWith(reviewerOf: (clock: FakeClock) => Reviewer) {
  const { clock, store } = storeWithPriorFail("short");
  const res = await runReview(
    { card: "A-1", repo: "/none", baseBranch: undefined },
    {
      store,
      clock,
      logger: new MemoryLogger(clock),
      reviewer: reviewerOf(clock),
      verifyResults: { find: () => null },
      lockDir: tempDir(),
      readCard: async () =>
        ok({
          id: "A-1",
          title: "t",
          description: "x\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: works\n",
        }),
      readChange: async () =>
        ok({
          baseCommit: BASE,
          headCommit: BASE,
          headTree: TREE,
          diff: diffOf(200),
          files: [],
          omitted: [],
        }),
    },
  );
  return { res, store };
}

describe("a codex exit 1 in the review gate", () => {
  test("a 429 only in stderr is a failed attempt, not a rate limit, and the line is shown", async () => {
    const line = "failed to read /home/u/.codex/429/config.toml";
    const { res, store } = await reviewWith((clock) => failingCodex(clock, "", `${line}\n`));
    expect(res.ok && res.value).toMatchObject({
      kind: "no-verdict",
      attempt: 1,
      reason: `process-failed: exit code 1: ${line}`,
    });
    expect(store.reviewBudget("A-1").no_verdict_attempts).toBe(1);
    expect(store.eventsOfKind("review.call").at(-1)?.data.outcome).toBe("no-verdict");
  });

  test("a 429 the JSON events report is still a rate limit, with no attempt", async () => {
    const events = JSON.stringify({ type: "error", message: "429 Too Many Requests" });
    const { res, store } = await reviewWith((clock) => failingCodex(clock, events, ""));
    expect(res.ok && res.value.kind).toBe("rate-limited");
    expect(store.reviewBudget("A-1").no_verdict_attempts).toBe(0);
    expect(store.eventsOfKind("review.call").at(-1)?.data.outcome).toBe("rate-limited");
  });
});
