/**
 * An arbiter call that meets a usage limit makes the whole review a wait: no row, no round, no
 * no-verdict count, and no `failed` arbiter event. Any other arbiter failure keeps the mark.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { arbiterFor } from "../../../src/gates/review/arbiter.ts";
import { runReview } from "../../../src/gates/review/gate.ts";
import { heldReviewerFactory, storeHolds } from "../../../src/gates/review/held.ts";
import type { ReviewerError, ReviewerReply } from "../../../src/gates/review/reviewer.ts";
import { VerifyResult } from "../../../src/verify/verify.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { tempDir } from "../../helpers/tmp.ts";

const T10 = Date.UTC(2026, 11, 24, 10, 0, 0);
const CLAUDE_LIMIT = "You've hit your limit ∙ resets 3pm (UTC)";
const CARD = "A-1";
const BASE = "a".repeat(40);
const FILE = "src/a.ts";
const DIFF = `diff --git a/${FILE} b/${FILE}\n@@ -1 +1 @@\n-old\n+new\n`;

const finding = (over: object = {}) => ({
  severity: "major",
  file: FILE,
  line: 1,
  problem: "add ignores its second argument",
  fix: "sum both",
  criterion_ref: "C1",
  decided_ref: null,
  prior_ref: null,
  caused_by_fix: false,
  unrequested_edit: false,
  evidence: null,
  also: [],
  ...over,
});
const stored = (id: string, over: object = {}) => ({
  ...finding(),
  id,
  disposition: "blocking",
  ...over,
});

type Reply = Result<ReviewerReply, ReviewerError>;
const said = (json: object): Reply => ok({ message: JSON.stringify(json), usage: null });
const limited = (): Reply =>
  err({ kind: "process-failed", detail: `claude exited 1: ${CLAUDE_LIMIT}`, usage: null });

/** A card with F1 raised twice and answered twice, so the next re-raise asks the arbiter. */
function world(arbiterAnswer: () => Reply, held = false) {
  const clock = new FakeClock(T10);
  const opened = Store.open(":memory:", clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const reviewer = new FakeReviewer(() =>
    ok({
      message: "",
      usage: null,
      structured: {
        verdict: "FAIL",
        findings: [finding({ prior_ref: "F1", evidence: "add(1, 2) returns 1" })],
      },
    }),
  );
  reviewer.autoStructure = false;
  const inner = new FakeReviewer(arbiterAnswer);
  const holds = storeHolds({ store: () => store, clock, hq: false, probeMinutes: 30 });
  if (held) holds.note("claude", CLAUDE_LIMIT, "review");
  const factory = held ? heldReviewerFactory(inner.factory(), holds) : inner.factory();
  const row = (findings: object[]) => {
    const n = store.reviewVerdictsForCard(CARD).length + 1;
    store.recordReviewVerdict({
      card_id: CARD,
      base_commit: BASE,
      head_tree: `seed${n}`,
      round: n,
      verdict: "FAIL",
      findings: JSON.stringify(findings),
    });
  };
  const reply = (kind: "fixed" | "disputed") => {
    clock.advance(10);
    store.recordFindingReply({
      card: CARD,
      finding: "F1",
      kind,
      ref: kind === "fixed" ? "c".repeat(40) : null,
      reason: kind === "disputed" ? "the second argument is summed" : null,
      expected_row: store.reviewVerdictsForCard(CARD).at(-1)?.id ?? 0,
    });
  };
  row([stored("F1")]);
  reply("fixed");
  row([stored("F1", { prior_ref: "F1" })]);
  reply("disputed");
  const tree = "9".repeat(40);
  const result = VerifyResult.parse({
    card_id: CARD,
    base_commit: BASE,
    head_commit: BASE,
    tree_id: tree,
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
      card_id: CardId.parse(CARD),
      base_commit: BASE,
      tree_id: tree,
      passed: true,
      verified_at: 1,
      result,
    },
    "static",
  );
  const run = () => {
    const logger = new MemoryLogger(clock);
    return runReview(
      { card: CARD, repo: "/none", baseBranch: undefined },
      {
        store,
        clock,
        logger,
        reviewer,
        arbiter: arbiterFor(factory, "codex", { clock, logger }),
        verifyResults: { find: () => null },
        lockDir: tempDir(),
        readCard: async () =>
          ok({
            id: CARD,
            title: "t",
            description: "x\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: add sums\n",
          }),
        readChange: async () =>
          ok({
            baseCommit: BASE,
            headCommit: BASE,
            headTree: tree,
            diff: DIFF,
            files: [{ path: FILE, text: "export const a = 1;\n" }],
            omitted: [],
          }),
      },
    );
  };
  return {
    store,
    inner,
    run,
    state: () => ({
      rows: store.reviewVerdictsForCard(CARD).length,
      budget: store.reviewBudget(CARD),
      arbiter: store.eventsOfKind("review.arbiter").map((e) => e.data),
    }),
  };
}

describe("an arbiter that meets a usage limit", () => {
  test("ends the review as rate-limited and stores nothing", async () => {
    const w = world(limited);
    const before = w.state();
    const res = await w.run();
    expect(res.ok && res.value.kind).toBe("rate-limited");
    expect(w.inner.prompts).toHaveLength(1);
    expect(w.state()).toEqual(before);
    expect(w.state().arbiter.filter((e) => JSON.stringify(e).includes('"failed"'))).toEqual([]);
  });

  test("with the arbiter held, gives the same result and calls no process", async () => {
    const w = world(() => said({ holds: false, reason: "x" }), true);
    const before = w.state();
    const res = await w.run();
    expect(res.ok && res.value.kind).toBe("rate-limited");
    expect(w.inner.prompts).toHaveLength(0);
    expect(w.state()).toEqual(before);
  });

  test("after the limit ends, the same review runs and settles", async () => {
    let answer: Reply = limited();
    const w = world(() => answer);
    expect((await w.run()).ok).toBe(true);
    answer = said({ holds: false, reason: "the code sums both" });
    const res = await w.run();
    expect(res.ok && res.value.kind).toBe("verdict");
    expect(w.state().rows).toBe(3);
  });
});

describe("an arbiter that fails for another reason", () => {
  test("an answer that is not valid JSON still gives a verdict and one failed event", async () => {
    const w = world(() => ok({ message: "not json", usage: null }));
    const res = await w.run();
    expect(res.ok && res.value.kind).toBe("verdict");
    const failed = w.store
      .eventsOfKind("review.arbiter")
      .filter((e) => JSON.stringify(e.data).includes('"outcome":"failed"'));
    expect(failed).toHaveLength(1);
  });
});

describe("the role text", () => {
  const text = readFileSync(join(import.meta.dir, "../../../roles/engineer.md"), "utf8");

  test("keeps the retries block and adds the line for a held provider", () => {
    expect(text).toContain(
      [
        "   retries: 5",
        `   1. On exit 6, run \`${"sleep"} 60\`.`,
        "   2. Run `devd review --card <card>` again.",
      ].join("\n"),
    );
    expect(text).toContain("A call during a `devd limit` hold does not count");
  });
});
