/**
 * The arbiter with Codex missing: which reviewers it is built from, which model each reply
 * reports, and when a Claude call after a Claude review settles a finding. `arbitrate` is
 * called directly with fake reviewers; `runReview` is used for the `review.call` event.
 */
import { describe, expect, test } from "bun:test";
import { FakeClock } from "../../../../src/core/clock.ts";
import type { ReviewTool } from "../../../../src/core/config.ts";
import { CardId } from "../../../../src/core/ids.ts";
import { MemoryLogger } from "../../../../src/core/log.ts";
import { err, ok, type Result } from "../../../../src/core/result.ts";
import { type FindingReplyRow, Store } from "../../../../src/core/store.ts";
import { type Answered, arbiterFor, arbitrate } from "../../../../src/gates/review/arbiter.ts";
import { runReview } from "../../../../src/gates/review/gate.ts";
import type { PriorFinding, StoredFinding } from "../../../../src/gates/review/lineage.ts";
import type {
  Reviewer,
  ReviewerError,
  ReviewerFactory,
  ReviewerReply,
} from "../../../../src/gates/review/reviewer.ts";
import { VerifyResult } from "../../../../src/verify/verify.ts";
import { tempDir } from "../../../helpers/tmp.ts";

const OPUS = "claude-opus-5-5";
const SONNET = "claude-sonnet-5-5";
const MISSING: ReviewerError = {
  kind: "process-failed",
  detail: "could not start codex",
  usage: null,
};
const QUOTA: ReviewerError = {
  kind: "process-failed",
  detail: "You've hit your usage limit.",
  usage: null,
};

type Reply = Result<ReviewerReply, ReviewerError>;
/** An arbiter answer; `model` is what the reply reports, absent for none. */
const said = (holds: boolean, model?: string): Reply => {
  const structured = { holds, reason: "the code sums both" };
  return ok({
    message: JSON.stringify(structured),
    usage: null,
    structured,
    ...(model === undefined ? {} : { model }),
  });
};

/** A factory that builds one fake per call and records what it was asked to build. */
function factory(answers: { codex?: () => Reply; claude?: (model: string) => Reply }) {
  const built: { tool: string; model: string }[] = [];
  const calls: { tool: string; model: string }[] = [];
  const make: ReviewerFactory = (deps) => {
    built.push({ tool: deps.tool, model: deps.model });
    const one: Reviewer = {
      model: deps.model,
      readsCheckout: false,
      review: async () => {
        calls.push({ tool: deps.tool, model: deps.model });
        const a = deps.tool === "codex" ? answers.codex?.() : answers.claude?.(deps.model);
        return a ?? err(MISSING);
      },
    };
    return one;
  };
  return { make, built, calls };
}

const FINDING: StoredFinding = {
  severity: "major",
  file: "src/a.ts",
  line: 1,
  problem: "add ignores its second argument",
  fix: "sum both",
  criterion_ref: "C1",
  decided_ref: null,
  caused_by_fix: false,
  unrequested_edit: false,
  evidence: "add(1, 2) returns 1",
  also: [],
  id: "F2",
  prior_ref: "F1",
  disposition: "blocking",
};
const PRIOR: PriorFinding = {
  ...FINDING,
  id: "F1",
  prior_ref: null,
  status: "open",
  first_round: 1,
  rounds: [1, 2],
  row_id: 2,
  first_places: [],
  widened_count: 0,
  waiver: null,
  reply: null,
};
const reply = (id: number, after: number): FindingReplyRow => ({
  id,
  card_id: "A-1",
  finding_id: "F1",
  kind: "disputed",
  ref: null,
  reason: "it sums both",
  after_row: after,
  at: id,
});

/** One `arbitrate` call for F1, asked on a review that `answered`. */
async function arbitrateWith(
  reviewTool: ReviewTool,
  make: ReviewerFactory,
  answered: Answered | undefined,
) {
  const clock = new FakeClock(1);
  const events: { kind: string; data: Record<string, unknown> }[] = [];
  const arbiter = arbiterFor(make, reviewTool, { clock, logger: new MemoryLogger(clock) });
  const marks = await arbitrate({
    arbiter,
    ...(answered === undefined ? {} : { answered }),
    criteria: [{ id: "C1", text: "add sums" }],
    findings: [FINDING],
    prior: [PRIOR],
    replies: [reply(1, 1), reply(2, 2)],
    rows: [],
    change: { diff: "", files: [] },
    clock,
    events: { append: (kind, data) => void events.push({ kind, data }) },
    logged: { card: "A-1", review: 3, budget_round: 3, base_commit: "a", head_tree: "b" },
  });
  return { marks, event: events[0]?.data, arbiter };
}

describe("a Claude review with Codex missing", () => {
  test("a Claude arbiter on another model closes the finding and both models are stored", async () => {
    const f = factory({ claude: () => said(false, SONNET) });
    const { marks, event } = await arbitrateWith("claude", f.make, { tool: "claude", model: OPUS });
    expect(event).toMatchObject({
      tool: "claude",
      model: SONNET,
      reviewer_model: OPUS,
      outcome: "closed",
    });
    expect(marks.get("F1")).toMatchObject({ holds: false, model: SONNET });
  });

  test("the Claude slot is the first model that is not the reported one", () => {
    const cases: [string, string][] = [
      [SONNET, OPUS],
      ["claude-opus-5-5-20261201", SONNET],
    ];
    for (const [reported, slot] of cases) {
      const f = factory({});
      arbiterFor(f.make, "claude", {
        clock: new FakeClock(1),
        logger: new MemoryLogger(new FakeClock(1)),
      }).reviewer({ tool: "claude", model: reported });
      expect(f.built).toEqual([
        { tool: "codex", model: "gpt-6.1-sol" },
        { tool: "claude", model: slot },
      ]);
    }
  });

  test("a Claude reply that reports no model fails, whatever the slot names", async () => {
    const f = factory({ claude: () => said(false) });
    const { marks, event } = await arbitrateWith("claude", f.make, { tool: "claude", model: OPUS });
    expect(event).toMatchObject({ outcome: "failed", reason: "the arbiter reported no model" });
    expect(marks.size).toBe(0);
  });

  test("a Codex reply that reports no model keeps the configured one", async () => {
    const f = factory({ codex: () => said(false) });
    const { event } = await arbitrateWith("claude", f.make, { tool: "claude", model: OPUS });
    expect(event).toMatchObject({ tool: "codex", model: "gpt-6.1-sol", outcome: "closed" });
  });

  test("a reply on the reviewer's own model fails and names it", async () => {
    const f = factory({ claude: () => said(false, "claude-opus-5-5-20261201") });
    const { marks, event } = await arbitrateWith("claude", f.make, { tool: "claude", model: OPUS });
    expect(event?.outcome).toBe("failed");
    expect(String(event?.reason)).toContain("claude-opus-5-5-20261201");
    expect(marks.size).toBe(0);
  });

  test("a reply that names no tool is taken as the configured Claude reviewer", async () => {
    const f = factory({ claude: () => said(false, OPUS) });
    const { marks, event } = await arbitrateWith("claude", f.make, { model: OPUS });
    expect(event?.outcome).toBe("failed");
    expect(marks.size).toBe(0);
    expect(f.built.at(-1)).toEqual({ tool: "claude", model: SONNET });
  });

  test("a review that reported no model builds no Claude slot", async () => {
    const f = factory({ claude: () => said(false, SONNET) });
    const { marks, event } = await arbitrateWith("claude", f.make, { tool: "claude" });
    expect(f.built.every((b) => b.tool === "codex")).toBe(true);
    expect(event).toMatchObject({
      outcome: "failed",
      reason: expect.stringContaining("the reviewer's model is unknown"),
    });
    expect(marks.size).toBe(0);
  });

  test("a review that fell back from Codex to Claude is arbitrated as a Claude review", async () => {
    const f = factory({ claude: (m) => said(false, m === SONNET ? SONNET : OPUS) });
    const { event } = await arbitrateWith("codex", f.make, { tool: "claude", model: OPUS });
    expect(f.built.at(-1)).toEqual({ tool: "claude", model: SONNET });
    expect(event?.outcome).toBe("closed");
    const same = factory({ claude: () => said(false, OPUS) });
    const after = await arbitrateWith("codex", same.make, { tool: "claude", model: OPUS });
    expect(after.event?.outcome).toBe("failed");
    expect(after.marks.size).toBe(0);
  });
});

describe("which arbiter answers", () => {
  test("Codex that answers is the arbiter and Claude is never asked", async () => {
    const f = factory({
      codex: () => said(false, "gpt-6.1-sol-2"),
      claude: () => said(false, SONNET),
    });
    const { event } = await arbitrateWith("claude", f.make, { tool: "claude", model: OPUS });
    expect(event).toMatchObject({ tool: "codex", model: "gpt-6.1-sol-2" });
    expect(f.calls.filter((c) => c.tool === "claude")).toHaveLength(0);
  });

  test("a Codex quota stop moves to Claude", async () => {
    const f = factory({ codex: () => err(QUOTA), claude: () => said(false, SONNET) });
    const { event } = await arbitrateWith("claude", f.make, { tool: "claude", model: OPUS });
    expect(event).toMatchObject({ tool: "claude", model: SONNET, outcome: "closed" });
  });

  test("a codex or vertex review is arbitrated by Claude on opus, with no model check", async () => {
    const cases: ReviewTool[] = ["codex", "vertex"];
    for (const tool of cases) {
      const f = factory({ claude: () => said(false) });
      const { event, marks } = await arbitrateWith(tool, f.make, { tool });
      expect(f.built.at(-1)).toEqual({ tool: "claude", model: OPUS });
      expect(event).toMatchObject({ tool: "claude", model: OPUS, outcome: "closed" });
      expect(marks.size).toBe(1);
    }
    const reported = factory({ claude: () => said(false, "claude-opus-5-5-20261201") });
    const { event } = await arbitrateWith("codex", reported.make, { tool: "codex" });
    expect(event?.model).toBe("claude-opus-5-5-20261201");
  });

  test("with no argument the arbiter builds the one slot of the table", () => {
    const f = factory({});
    const clock = new FakeClock(1);
    const arbiter = arbiterFor(f.make, "claude", { clock, logger: new MemoryLogger(clock) });
    arbiter.reviewer();
    expect(f.built).toEqual([{ tool: "codex", model: "gpt-6.1-sol" }]);
    expect(arbiter.tool).toBe("codex");
  });
});

describe("the review.call event", () => {
  test("a reply that reports no model has no reported_model; one that reports a model has it", async () => {
    for (const model of [undefined, OPUS]) {
      const clock = new FakeClock(1_000);
      const opened = Store.open(":memory:", clock);
      if (!opened.ok) throw new Error("store");
      const store = opened.value;
      const baseCommit = "a".repeat(40);
      const tree = "b".repeat(40);
      const result = VerifyResult.parse({
        card_id: "A-1",
        base_commit: baseCommit,
        head_commit: baseCommit,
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
          card_id: CardId.parse("A-1"),
          base_commit: baseCommit,
          tree_id: tree,
          passed: true,
          verified_at: 1,
          result,
        },
        "static",
      );
      const structured = { verdict: "PASS", findings: [] };
      const reviewer: Reviewer = {
        model: "latest",
        readsCheckout: false,
        review: async () =>
          ok({
            message: JSON.stringify(structured),
            usage: null,
            structured,
            by: { tool: "claude", model: "latest" },
            ...(model === undefined ? {} : { model }),
          }),
      };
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
              description: "x\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: add sums\n",
            }),
          readChange: async () =>
            ok({
              baseCommit,
              headCommit: baseCommit,
              headTree: tree,
              diff: "",
              files: [],
              omitted: [],
            }),
        },
      );
      expect(res.ok && res.value.kind).toBe("verdict");
      const data = store.eventsOfKind("review.call").at(-1)?.data ?? {};
      expect(data.model).toBe("latest");
      if (model === undefined) expect("reported_model" in data).toBe(false);
      else expect(data.reported_model).toBe(model);
    }
  });
});
