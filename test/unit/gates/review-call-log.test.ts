/**
 * Each review verdict row stores the tool, model, version and tokens of the call that gave it.
 * With a quota stop on the first reviewer, the row holds the fallback reviewer's values.
 */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { fallbackReviewer } from "../../../src/gates/review/fallback.ts";
import { runReview } from "../../../src/gates/review/gate.ts";
import {
  type ReviewerError,
  type ReviewerFactory,
  type ReviewerReply,
  reviewCall,
} from "../../../src/gates/review/reviewer.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { VerifyResult } from "../../../src/verify/verify.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

const BASE = "a".repeat(40);
const TREE = "b".repeat(40);
const PASS = JSON.stringify({ verdict: "PASS", findings: [] });
const CODEX_VERSION = "0.159.2";
const CLAUDE_VERSION = "2.1.330";

/** A factory whose reviewers answer by tool: a codex reviewer fails on quota when `codexDown`. */
function factoryOf(codexDown: boolean): ReviewerFactory {
  return (d) => ({
    model: d.model,
    readsCheckout: false,
    async review() {
      if (d.tool === "codex" && codexDown) {
        const e: ReviewerError = {
          kind: "process-failed",
          detail: "429 Too Many Requests",
          usage: null,
        };
        return err(e);
      }
      const codex = d.tool === "codex";
      const reply: ReviewerReply = {
        message: PASS,
        structured: JSON.parse(PASS),
        usage: codex
          ? { input_tokens: 11, cache_read_tokens: 4, cache_creation_tokens: 0, output_tokens: 3 }
          : {
              input_tokens: 70,
              cache_read_tokens: 20,
              cache_creation_tokens: 10,
              output_tokens: 5,
            },
      };
      return ok(reply);
    },
  });
}

const version = (tool: string) => (tool === "codex" ? CODEX_VERSION : CLAUDE_VERSION);

async function codeReview(codexDown: boolean) {
  const clock = new FakeClock(1_000);
  const logger = new MemoryLogger(clock);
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
  const reviewer = fallbackReviewer(
    "code",
    [
      { tool: "codex", model: "gpt-6-sol" },
      { tool: "claude", model: "claude-opus-5-5" },
    ],
    factoryOf(codexDown),
    { clock, logger, version },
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
          description:
            "x\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: works\n",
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
  return store.latestReviewVerdict("A-1", BASE, TREE);
}

test("a code review verdict row holds the first reviewer's tool, model, version and tokens", async () => {
  const row = await codeReview(false);
  expect(row).toMatchObject({
    review_tool: "codex",
    review_model: "gpt-6-sol",
    review_model_version: CODEX_VERSION,
    review_input_tokens: 15,
    review_output_tokens: 3,
  });
});

test("after a quota stop of the first reviewer the row holds the fallback reviewer's values", async () => {
  const row = await codeReview(true);
  expect(row).toMatchObject({
    review_tool: "claude",
    review_model: "claude-opus-5-5",
    review_model_version: CLAUDE_VERSION,
    review_input_tokens: 100,
    review_output_tokens: 5,
  });
});

test("a spec review row holds the answering reviewer's call", async () => {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      connections: {},
      projects: {},
      reviewers: { spec: [{ tool: "codex", model: "gpt-6-sol" }, { tool: "claude" }] },
    }),
  );
  const dir = checkoutDir();
  const draft = join(dir, "d");
  writeFileSync(
    draft,
    "A change.\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: x\n",
  );
  const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
  const structured = {
    verdict: "PASS",
    review_text: "VERDICT: PASS",
    untagged_slow_criteria: [],
    real_run_criteria: [],
    long_wait_criteria: [],
  };
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home },
    cwd: dir,
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: factory,
    reviewer: (d) => ({
      model: d.model,
      readsCheckout: false,
      async review() {
        if (d.tool === "codex")
          return err({ kind: "process-failed", detail: "429 Too Many Requests", usage: null });
        return ok({
          message: "VERDICT: PASS",
          structured,
          usage: {
            input_tokens: 9,
            cache_read_tokens: 1,
            cache_creation_tokens: 0,
            output_tokens: 2,
          },
        });
      },
    }),
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("not used");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("not used");
    },
    readStdin: async () => "",
    toolVersion: async (tool) => version(tool),
  };
  await main(["review", "spec", draft, "--card", "A-2"], deps);
  const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1));
  if (!opened.ok) throw new Error("store");
  const [row] = opened.value.specReviewsForCard("A-2");
  opened.value.close();
  expect(row).toMatchObject({
    review_tool: "claude",
    review_model_version: CLAUDE_VERSION,
    review_input_tokens: 10,
    review_output_tokens: 2,
  });
});

test("a slot with no model stores the model the reply names", async () => {
  const clock = new FakeClock(1_000);
  const reviewer = fallbackReviewer(
    "code",
    [{ tool: "claude", model: null }],
    (d) => ({
      model: d.model,
      readsCheckout: false,
      async review() {
        return ok({ message: PASS, usage: null, model: "claude-opus-5-5-20261101" });
      },
    }),
    { clock, logger: new MemoryLogger(clock), version },
  );
  const res = await reviewer.review("p");
  if (!res.ok) throw new Error("the reviewer failed");
  expect(reviewCall(res.value, "x")).toMatchObject({
    tool: "claude",
    model: "claude-opus-5-5-20261101",
    model_version: CLAUDE_VERSION,
  });
});

test("the claude reviewer reads the model its result names, the one with the most tokens", async () => {
  const { claudeReviewerWith } = await import("../../../src/sessions/claude/reviewer.ts");
  const clock = new FakeClock(1_000);
  const stdout = JSON.stringify({
    result: PASS,
    structured_output: JSON.parse(PASS),
    usage: { input_tokens: 5, output_tokens: 2 },
    modelUsage: {
      "claude-haiku-4-5-20251001": { inputTokens: 3, outputTokens: 1 },
      "claude-opus-5-5-20261101": { inputTokens: 900, outputTokens: 40 },
    },
  });
  const reviewer = claudeReviewerWith(async () =>
    ok({
      pid: 1,
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout,
      stderr: "",
      truncated: false,
      durationMs: 1,
    }),
  )({ clock, logger: new MemoryLogger(clock), tool: "claude", model: "latest" });
  const res = await reviewer.review("p");
  expect(res.ok && res.value.model).toBe("claude-opus-5-5-20261101");
});
