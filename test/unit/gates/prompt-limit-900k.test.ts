import { describe, expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { Change } from "../../../src/gates/review/change.ts";
import { describeReviewError, runReview } from "../../../src/gates/review/gate.ts";
import { budgetPrompt, PROMPT_LIMIT, type PromptInput } from "../../../src/gates/review/prompt.ts";
import { VerifyResult } from "../../../src/verify/verify.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { tempDir } from "../../helpers/tmp.ts";

const BASE = "a".repeat(40);
const TREE = "b".repeat(40);

function diffOf(chars: number): string {
  const head = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n";
  return `${head}+${"x".repeat(chars - head.length - 2)}\n`;
}

const change = (over: Partial<Change>): Change => ({
  baseCommit: BASE,
  headCommit: BASE,
  headTree: TREE,
  diff: "",
  files: [],
  omitted: [],
  ...over,
});

const input = (c: Change): PromptInput => ({
  card: { id: "A-1", title: "t", description: "x" },
  change: c,
  verify: null,
  round: 1,
  checkingFixes: false,
  criteria: [],
  decided: [],
  prior: [],
});

describe("the 900,000-character review prompt limit", () => {
  test("832,000 characters of files and a 278,000 diff fit; small files stay, big ones are named", () => {
    expect(PROMPT_LIMIT).toBe(900_000);
    const big = Array.from({ length: 4 }, (_, i) => ({
      path: `src/big${i}.ts`,
      text: "b".repeat(200_000),
    }));
    const small = [
      { path: "src/s1.ts", text: "s".repeat(15_000) },
      { path: "src/s2.ts", text: "t".repeat(17_000) },
    ];
    const diff = diffOf(278_000);
    const built = budgetPrompt(input(change({ diff, files: [...small, ...big] })));
    expect(built.text.length).toBeLessThanOrEqual(900_000);
    expect(built.text).toContain(diff);
    for (const f of small) expect(built.text).toContain(`### ${f.path}\n\n\`\`\`\n${f.text}\n`);
    const left = big.filter((f) => !built.text.includes(`### ${f.path}\n`));
    expect(left.length).toBeGreaterThan(0);
    for (const f of left) expect(built.text).toContain(`${f.path} (too large)`);
  });

  test("a 899,000-character diff is refused with the size and the limit; codex is not called", async () => {
    const clock = new FakeClock(1_000);
    const opened = Store.open(`${tempDir()}/devd.db`, clock);
    if (!opened.ok) throw new Error("store");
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
    opened.value.putVerification(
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
    const reviewer = new FakeReviewer(() => ok({ message: "", usage: null }));
    const res = await runReview(
      { card: "A-1", repo: "/none", baseBranch: undefined },
      {
        store: opened.value,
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
          ok(change({ diff: diffOf(899_000), files: [{ path: "src/f.ts", text: "f" }] })),
      },
    );
    expect(reviewer.prompts).toHaveLength(0);
    if (res.ok) throw new Error(`not refused ${JSON.stringify(res.value).slice(0, 300)}`);
    const text = describeReviewError(res.error);
    expect(text).toMatch(/the review prompt is \d+ characters/);
    expect(text).toContain("over the limit of 900000");
  });
});
