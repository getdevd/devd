import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { describeReviewError, runReview } from "../../../src/gates/review/gate.ts";
import { VerifyResult } from "../../../src/verify/verify.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { tempDir } from "../../helpers/tmp.ts";

const BASE = "a".repeat(40);
const TREE = "b".repeat(40);
const GOOD = "x\n\n## Acceptance criteria\n\nC1 | kind: pre-merge | assert: works\n";
const OLD = "x\n\n## Acceptance criteria\n\n1. [unit] works\n";

/** A store with a PASS verify for the change and the card text `saved`, when there is one. */
function storeWith(saved: string | null) {
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  store.putVerification(
    {
      card_id: CardId.parse("A-1"),
      base_commit: BASE,
      tree_id: TREE,
      passed: true,
      verified_at: 1,
      result: VerifyResult.parse({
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
      }),
    },
    "static",
  );
  if (saved !== null)
    store.saveCardText({
      card_id: LinearId.parse("A-1"),
      connection: "c",
      title: "t",
      description: saved,
      saved_at: 2,
    });
  return { clock, store };
}

async function review(saved: string | null, shown: string) {
  const { clock, store } = storeWith(saved);
  const reviewer = new FakeReviewer(() =>
    ok({ message: JSON.stringify({ verdict: "PASS", findings: [] }), usage: null }),
  );
  const res = await runReview(
    { card: "A-1", repo: "/none", baseBranch: undefined },
    {
      store,
      clock,
      logger: new MemoryLogger(clock),
      reviewer,
      verifyResults: { find: () => null },
      lockDir: tempDir(),
      readCard: async () => ok({ id: "A-1", title: "t", description: shown }),
      readChange: async () =>
        ok({
          baseCommit: BASE,
          headCommit: BASE,
          headTree: TREE,
          diff: "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n+x\n",
          files: [],
          omitted: [],
        }),
    },
  );
  return { res, prompts: reviewer.prompts };
}

describe("the review gate reads the stored criteria of the card", () => {
  test("a saved text with criteria_error is refused with the reason, with no reviewer call", async () => {
    const r = await review(OLD, GOOD);
    expect(r.prompts).toHaveLength(0);
    expect(r.res.ok).toBe(false);
    if (r.res.ok) throw new Error("the review was not refused");
    expect(describeReviewError(r.res.error)).toContain("not a criterion record");
  });

  test("a saved text with records gives the reviewer those records", async () => {
    const r = await review(GOOD, GOOD);
    expect(r.res.ok).toBe(true);
    expect(JSON.stringify(r.prompts)).toContain("C1");
  });

  test("a text that is not saved yet is read from its own text, and refused when it is unreadable", async () => {
    const good = await review(null, GOOD);
    expect(good.res.ok).toBe(true);
    const old = await review(null, OLD);
    expect(old.prompts).toHaveLength(0);
    expect(old.res.ok).toBe(false);
  });
});
