/**
 * `devd review` for a reviewer that reads a checkout: the prompt lists the changed paths and
 * holds no file text, no no-tool rule, no head commit and no temp path; the prompt limit still
 * applies; and every `review.call` records the call's tool uses, for both reviewers.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import type { RunDeps, RunOutput, RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import type { Change } from "../../../src/gates/review/change.ts";
import { codexReviewerWith } from "../../../src/gates/review/codex.ts";
import { describeReviewError, runReview } from "../../../src/gates/review/gate.ts";
import { checkoutPrompt } from "../../../src/gates/review/prompt.ts";
import type {
  Reviewer,
  ReviewerError,
  ReviewerReply,
  ReviewOptions,
} from "../../../src/gates/review/reviewer.ts";
import { claudeReviewerWith } from "../../../src/sessions/claude/reviewer.ts";
import { VerifyResult } from "../../../src/verify/verify.ts";
import { tempDir } from "../../helpers/tmp.ts";

const BASE = "a".repeat(40);
const TREE = "b".repeat(40);
const OLD_TREE = "c".repeat(40);
const HEAD_1 = "1".repeat(40);
const HEAD_2 = "2".repeat(40);
const MARK = "MARK_7f3c";

/** A diff of `src/a.ts` that does not show the line holding MARK. */
const DIFF =
  "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-export const a = 0;\n+export const a = 1;\n";

const CARD = {
  id: "A-1",
  title: "t",
  description: "x\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: works\n",
};

/** A store with a PASS verify of the change; with `prior`, an earlier FAIL row on another tree. */
function storeFor(prior?: string) {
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
  if (prior !== undefined)
    store.recordReviewVerdict({
      card_id: "A-1",
      base_commit: BASE,
      head_tree: OLD_TREE,
      round: 1,
      verdict: "FAIL",
      findings: JSON.stringify([
        { severity: "major", file: "src/a.ts", line: 1, problem: prior, fix: "change it" },
      ]),
    });
  return { clock, store };
}

const changeOf = (over: Partial<Change> = {}): Change => ({
  baseCommit: BASE,
  headCommit: HEAD_1,
  headTree: TREE,
  diff: DIFF,
  files: [{ path: "src/a.ts", text: `export const a = 1;\n// ${MARK}\n` }],
  omitted: [],
  paths: ["src/a.ts"],
  ...over,
});

/** A reviewer that reads a checkout and records each prompt and option set it got. */
class CheckoutReader implements Reviewer {
  readonly model = "m";
  readonly readsCheckout = true;
  readonly prompts: string[] = [];
  readonly options: (ReviewOptions | undefined)[] = [];
  async review(
    prompt: string,
    options?: ReviewOptions,
  ): Promise<Result<ReviewerReply, ReviewerError>> {
    this.prompts.push(prompt);
    this.options.push(options);
    return ok({ message: "", usage: null, structured: { verdict: "PASS", findings: [] } });
  }
}

/** One review of `change` by `reviewer`; the checkout dirs it made. */
async function reviewOf(
  reviewer: Reviewer,
  change: Change,
  setup = storeFor(),
): Promise<{ res: Awaited<ReturnType<typeof runReview>>; store: Store; made: string[] }> {
  const { clock, store } = setup;
  const made: string[] = [];
  const res = await runReview(
    { card: "A-1", repo: "/none", baseBranch: undefined },
    {
      store,
      clock,
      logger: new MemoryLogger(clock),
      reviewer,
      verifyResults: { find: () => null },
      lockDir: tempDir(),
      readCard: async () => ok(CARD),
      readChange: async () => ok(change),
      makeCheckout: async () => {
        const dir = tempDir("devd-review-checkout-");
        made.push(dir);
        return ok({ dir, remove: () => {} });
      },
    },
  );
  return { res, store, made };
}

describe("the prompt of a reviewer that reads a checkout", () => {
  test("lists the changed path and holds neither its text nor the no-tool rule", async () => {
    const reviewer = new CheckoutReader();
    const { made } = await reviewOf(reviewer, changeOf());
    const [prompt] = reviewer.prompts;
    expect(made).toHaveLength(1);
    expect(reviewer.options[0]?.checkout).toBe(made[0]);
    expect(prompt).toContain("## Changed files at HEAD\n\n- src/a.ts\n\n");
    expect(prompt).not.toContain(MARK);
    expect(prompt).not.toContain("Make no tool calls");
    expect(prompt).not.toContain("A tool call ends the review");
    expect(prompt).toContain("Read, Grep and Glob are available inside it");
  });

  test("two head commits of the same base and tree, from two checkouts, give the same prompt", async () => {
    const reviewer = new CheckoutReader();
    const first = await reviewOf(reviewer, changeOf({ headCommit: HEAD_1 }));
    const second = await reviewOf(reviewer, changeOf({ headCommit: HEAD_2 }));
    const [one, two] = reviewer.prompts;
    expect(first.made[0]).not.toBe(second.made[0]);
    expect(one).toBe(two ?? "");
    for (const p of [one, two]) {
      expect(p).not.toContain(HEAD_1);
      expect(p).not.toContain(HEAD_2);
      expect(p).not.toContain(first.made[0] ?? "-");
      expect(p).not.toContain(second.made[0] ?? "-");
    }
  });

  test("a change of two repos lists each repo's paths and says where each repo is", () => {
    const parts = ["api", "web"].map((key) => ({
      key,
      repo: `/r/${key}`,
      baseCommit: BASE,
      headCommit: key === "api" ? HEAD_1 : HEAD_2,
      headTree: TREE,
      landed: false,
    }));
    const change = changeOf({
      diff: "diff --git a/api/x.ts b/api/x.ts\n+x\ndiff --git a/web/y.ts b/web/y.ts\n+y\n",
      files: [],
      paths: ["api/x.ts", "web/y.ts"],
      parts,
    });
    const { text } = checkoutPrompt(input(change));
    expect(text).toContain("- api/x.ts\n- web/y.ts");
    expect(text).toContain("./api/");
    expect(text).toContain("./web/");
  });

  test("a delta review lists the delta paths and a deleted cited path", () => {
    const change = changeOf({
      diff: "",
      delta: {
        base: OLD_TREE,
        diff: "diff --git a/b.ts b/b.ts\n+b\n",
        paths: ["b.ts"],
        lines: new Map(),
      },
      files: [{ path: "b.ts", text: MARK }],
      omitted: ["gone.ts (deleted)"],
      paths: ["b.ts"],
    });
    const { text, budgetOmitted, unbudgetedChars } = checkoutPrompt(input(change));
    expect(text).toContain("- b.ts\n- gone.ts (deleted)");
    expect(text).not.toContain(MARK);
    expect(budgetOmitted).toBe(0);
    expect(unbudgetedChars).toBe(text.length);
  });

  test("a 900,000-character diff with 150,000 characters of prior findings is refused with no call", async () => {
    const reviewer = new CheckoutReader();
    const head = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n";
    const diff = `${head}+${"x".repeat(900_000 - head.length - 2)}\n`;
    const { res, store, made } = await reviewOf(
      reviewer,
      changeOf({ diff, files: [] }),
      storeFor("P".repeat(150_000)),
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.kind).toBe("prompt-too-large");
    expect(describeReviewError(res.error)).toContain("over the limit of 900000");
    expect(reviewer.prompts).toHaveLength(0);
    expect(made).toHaveLength(0);
    expect(store.eventsOfKind("review.call")).toHaveLength(0);
  });
});

function input(change: Change) {
  return {
    card: CARD,
    change,
    verify: null,
    round: 1,
    checkingFixes: false,
    criteria: [],
    decided: [],
    prior: [],
  };
}

const FAIL_ANSWER = {
  verdict: "FAIL",
  findings: [
    {
      severity: "major",
      file: "src/a.ts",
      line: 1,
      problem: "a is wrong",
      fix: "fix a",
      criterion_ref: "C1",
      decided_ref: null,
      prior_ref: null,
      caused_by_fix: false,
      unrequested_edit: false,
      evidence: null,
      also: [],
    },
  ],
};
const PASS_ANSWER = { verdict: "PASS", findings: [] };

type Ending = "PASS" | "FAIL" | "timeout" | "rate-limited";

const output = (stdout: string, over: Partial<RunOutput> = {}): RunOutput => ({
  pid: 1,
  exitCode: 0,
  signal: null,
  timedOut: false,
  stdout,
  stderr: "",
  truncated: false,
  durationMs: 1,
  ...over,
});

/** The claude stream of a call that used two tools and ended as `ending`. */
function claudeRun(ending: Ending): { chunks: string[]; out: Partial<RunOutput> } {
  const line = (e: object) => `${JSON.stringify(e)}\n`;
  const use = (id: string) =>
    line({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Grep" }] } });
  const usage = { input_tokens: 10, output_tokens: 5 };
  const chunks = [use("t1"), use("t2")];
  if (ending === "timeout") return { chunks, out: { timedOut: true, exitCode: null } };
  if (ending === "rate-limited") {
    const r = { type: "result", is_error: true, result: "API Error: 429 Too Many Requests", usage };
    return { chunks: [...chunks, line(r)], out: { exitCode: 1 } };
  }
  const answer = ending === "PASS" ? PASS_ANSWER : FAIL_ANSWER;
  const r = {
    type: "result",
    subtype: "success",
    is_error: false,
    result: JSON.stringify(answer),
    structured_output: answer,
    usage,
  };
  return { chunks: [...chunks, line(r)], out: {} };
}

/** The codex events of a call that ended as `ending`. */
function codexRun(ending: Ending): { chunks: string[]; out: Partial<RunOutput> } {
  const line = (e: object) => `${JSON.stringify(e)}\n`;
  if (ending === "timeout") return { chunks: [], out: { timedOut: true, exitCode: null } };
  if (ending === "rate-limited")
    return {
      chunks: [line({ type: "error", message: "429 Too Many Requests" })],
      out: { exitCode: 1 },
    };
  const answer = ending === "PASS" ? PASS_ANSWER : FAIL_ANSWER;
  const message = {
    type: "item.completed",
    item: { type: "agent_message", text: JSON.stringify(answer) },
  };
  return { chunks: [line(message)], out: {} };
}

/** A real reviewer of `tool` on a fake start that plays `ending` and takes 7 s of the clock. */
function reviewerFor(tool: "claude" | "codex", ending: Ending, clock: FakeClock): Reviewer {
  const { chunks, out } = tool === "claude" ? claudeRun(ending) : codexRun(ending);
  const start = async (_req: RunRequest, deps: RunDeps) => {
    for (const c of chunks) deps.onStdout?.(c);
    clock.advance(7_000);
    return ok(output(chunks.join(""), out));
  };
  const deps = { clock, logger: new MemoryLogger(clock), model: "m", tool };
  return tool === "claude"
    ? claudeReviewerWith(start)(deps)
    : codexReviewerWith(start, { signal: () => {}, alive: () => false })(deps);
}

describe("review.call records the tool uses of the call", () => {
  const cases: [Ending, string][] = [
    ["PASS", "PASS"],
    ["FAIL", "FAIL"],
    ["timeout", "no-verdict"],
    ["rate-limited", "rate-limited"],
  ];
  const tools: ("claude" | "codex")[] = ["claude", "codex"];
  for (const tool of tools)
    for (const [ending, outcome] of cases)
      test(`${tool}: ${ending} logs tool_calls and duration_ms`, async () => {
        const setup = storeFor();
        const reviewer = reviewerFor(tool, ending, setup.clock);
        const { store } = await reviewOf(reviewer, changeOf(), setup);
        const calls = store.eventsOfKind("review.call");
        expect(calls).toHaveLength(1);
        const data = calls[0]?.data;
        expect(data?.outcome).toBe(outcome);
        expect(data?.tool_calls).toBe(tool === "claude" ? 2 : 0);
        expect(data?.duration_ms).toBe(7_000);
        expect(store.reviewBudget("A-1").no_verdict_attempts).toBe(ending === "timeout" ? 1 : 0);
      });
});
