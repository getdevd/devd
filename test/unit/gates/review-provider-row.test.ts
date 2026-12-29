import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { runReview } from "../../../src/gates/review/gate.ts";
import type { Reviewer } from "../../../src/gates/review/reviewer.ts";
import { VerifyResult } from "../../../src/verify/verify.ts";
import { tempDir } from "../../helpers/tmp.ts";

const BASE = "a".repeat(40);
const TREE = "b".repeat(40);

async function setup(reviewer: Reviewer) {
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
  const run = () =>
    runReview(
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
            diff: "diff --git a/src/a.ts b/src/a.ts\n+x\n",
            files: [],
            omitted: [],
          }),
      },
    );
  return { store, run };
}

const PASS = JSON.stringify({ verdict: "PASS", findings: [] });

test("a provider reviewer's model id and token counts land on the review.call row", async () => {
  const mod = await import("../../../src/gates/review/provider.ts").catch(() => null);
  expect(mod?.vertexReviewerWith).toBeDefined();
  expect(mod?.openrouterReviewerWith).toBeDefined();
  const clock = new FakeClock(1_000);
  const logger = new MemoryLogger(clock);
  const reply = (body: unknown) => async () => new Response(JSON.stringify(body));
  const cases = [
    {
      model: "gemini-neon",
      factory: mod?.vertexReviewerWith({
        fetch: reply({
          candidates: [{ content: { parts: [{ text: PASS }] } }],
          usageMetadata: {
            promptTokenCount: 120,
            cachedContentTokenCount: 20,
            candidatesTokenCount: 30,
          },
        }),
        project: "p",
        region: "global",
        token: async () => ok("t"),
      }),
      counts: { input_tokens: 100, cache_read_tokens: 20, output_tokens: 30 },
    },
    {
      model: "xiaomi/mimo-v2",
      factory: mod?.openrouterReviewerWith({
        fetch: reply({
          choices: [{ message: { content: PASS } }],
          usage: { prompt_tokens: 50, completion_tokens: 7 },
        }),
        keyVar: "K",
        env: { K: "v" },
      }),
      counts: { input_tokens: 50, cache_read_tokens: 0, output_tokens: 7 },
    },
  ];
  for (const c of cases) {
    const reviewer = c.factory?.({ clock, logger, tool: "vertex", model: c.model });
    expect(reviewer).toBeDefined();
    if (reviewer === undefined) continue;
    const t = await setup(reviewer);
    const res = await t.run();
    expect(res.ok && res.value.kind).toBe("verdict");
    const call = t.store.eventsOfKind("review.call").at(-1);
    expect(call?.data.model).toBe(c.model);
    expect(call?.data).toMatchObject(c.counts);
  }
});
