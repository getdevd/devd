/** The `review.call` event names the tool of the first reviewer tried, and the one that answered. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../../src/core/clock.ts";
import { CardId } from "../../../../src/core/ids.ts";
import { MemoryLogger } from "../../../../src/core/log.ts";
import { err, ok } from "../../../../src/core/result.ts";
import { Store } from "../../../../src/core/store.ts";
import { fallbackReviewer } from "../../../../src/gates/review/fallback.ts";
import { runReview } from "../../../../src/gates/review/gate.ts";
import type { ReviewerFactory } from "../../../../src/gates/review/reviewer.ts";
import { VerifyResult } from "../../../../src/verify/verify.ts";
import { tempDir } from "../../../helpers/tmp.ts";

const BASE = "a".repeat(40);
const TREE = "b".repeat(40);
const PASS = JSON.stringify({ verdict: "PASS", findings: [] });

async function callEvent(claudeDown: boolean) {
  const clock = new FakeClock(1_000);
  const logger = new MemoryLogger(clock);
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
  const factory: ReviewerFactory = (d) => ({
    model: d.model,
    readsCheckout: false,
    async review() {
      if (d.tool === "claude" && claudeDown)
        return err({ kind: "process-failed", detail: "429 Too Many Requests", usage: null });
      return ok({ message: PASS, structured: JSON.parse(PASS), usage: null });
    },
  });
  const reviewer = fallbackReviewer(
    "code",
    [
      { tool: "claude", model: null },
      { tool: "codex", model: null },
    ],
    factory,
    { clock, logger },
  );
  const res = await runReview(
    { card: "A-1", repo: "/none", baseBranch: undefined },
    {
      store,
      clock,
      logger,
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
          diff: "diff --git a/src/a.ts b/src/a.ts\n+x\n",
          files: [],
          omitted: [],
        }),
    },
  );
  expect(res.ok).toBe(true);
  return store.listEvents().find((e) => e.kind === "review.call");
}

test("a review that Codex answered after a Claude quota stop logs first_tool claude, tool codex", async () => {
  const event = await callEvent(true);
  expect(event?.data).toMatchObject({ first_tool: "claude", tool: "codex" });
});

test("a review that the first reviewer answered logs the same tool twice", async () => {
  const event = await callEvent(false);
  expect(event?.data).toMatchObject({ first_tool: "claude", tool: "claude" });
});
