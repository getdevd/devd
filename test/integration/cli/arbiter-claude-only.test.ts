/**
 * A disputed finding is settled with Codex missing: the arbiter is a fresh Claude call on a
 * model other than the one that reviewed. Real store, real git and the real `devd review` and
 * `devd review reply` commands; the reviewers are injected and report their own model.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type CliDeps, EXIT_OK } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { CardId } from "../../../src/core/ids.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { Reviewer, ReviewerFactory } from "../../../src/gates/review/reviewer.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { VerifyResult } from "../../../src/verify/verify.ts";
import { budget } from "../../helpers/budget.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

setDefaultTimeout(budget({ git: 60 }));

const CARD = "A-1";
const REVIEWER_MODEL = "claude-opus-5-5";
const config = {
  connections: {
    one: {
      kind: "linear",
      workspace: "personal",
      team: "A",
      api_key_env: "DEVD_TEST_KEY_ONE",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { p1: { repo: "/r/example-handle2/one", connection: "one" } },
};
const TEXT = `add() returns the sum.

## Acceptance criteria
C1 | kind: pre-merge | assert: add sums
`;
const FINDING = {
  severity: "major",
  file: "src/sum.ts",
  line: 1,
  problem: "add ignores its second argument",
  fix: "sum both",
  criterion_ref: "C1",
  decided_ref: null,
  prior_ref: "F1",
  caused_by_fix: false,
  unrequested_edit: false,
  evidence: "add(1, 2) returns 1",
  also: [],
};

/** What the injected Claude arbiter reports: `holds` and the model its reply names. */
type Plan = { readonly holds: boolean; readonly model: string };

async function setup(plan: Plan) {
  const home = lastingTempDir("devd-arbiter-claude-", () => {});
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const dbPath = join(home, ".devd", "devd.db");
  const tracker = new FakeTracker([{ id: "todo", name: "Todo" }]);
  tracker.put(CARD, "Todo", "Make add() add", TEXT);
  const { factory } = fakeFactory({ one: tracker });
  const repo = await GitRepo.create(
    { "src/sum.ts": "export const add = () => 0;\n" },
    lastingTempDir("devd-arbiter-repo-", () => {}),
  );
  await repo.git(["checkout", "-q", "-b", "work"]);
  repo.write("src/sum.ts", "export const add = (a: number, b: number) => a + b;\n");
  await repo.commitAll("implement add");
  const clock = new SupervisedClock(1_000);
  const arbiterCalls: string[] = [];
  const reviewerFactory: ReviewerFactory = (deps) => {
    const one: Reviewer = {
      model: deps.model,
      readsCheckout: false,
      async review(prompt) {
        if (deps.tool === "codex")
          return err({ kind: "process-failed", detail: "could not start codex", usage: null });
        if (prompt.startsWith("You are the arbiter")) {
          arbiterCalls.push(deps.model);
          const structured = { holds: plan.holds, reason: "the code sums both" };
          return ok({
            message: JSON.stringify(structured),
            usage: null,
            structured,
            model: plan.model,
          });
        }
        // The review itself, which raises the same finding every time.
        const structured = { verdict: "FAIL", findings: [FINDING] };
        return ok({
          message: JSON.stringify(structured),
          usage: null,
          structured,
          model: REVIEWER_MODEL,
        });
      },
    };
    return one;
  };
  const depsOf = (out: string[], errs: string[]): CliDeps => ({
    clock,
    env: { HOME: home, DEVD_TEST_KEY_ONE: "sentinel-value-one" },
    cwd: repo.dir,
    out: (t) => out.push(t),
    err: (t) => errs.push(t),
    which: () => null,
    tracker: factory,
    reviewer: reviewerFactory,
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("these tests never start a session");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("these tests never ship");
    },
    readStdin: async () => "",
  });
  async function cli(argv: readonly string[]) {
    const out: string[] = [];
    const errs: string[] = [];
    const code = await main(argv, depsOf(out, errs));
    return { code, out: out.join(""), err: errs.join("") };
  }
  function withStore<T>(fn: (s: Store) => T): T {
    const opened = Store.open(dbPath, clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    try {
      return fn(opened.value);
    } finally {
      opened.value.close();
    }
  }
  let moved = 0;
  /** One `devd review` of a new tree. */
  async function review() {
    repo.write("moved.txt", `${++moved}\n`);
    await repo.commitAll(`move ${moved}`);
    const base = await repo.git(["merge-base", "main", "HEAD"]);
    const tree = await repo.git(["rev-parse", "HEAD^{tree}"]);
    const result = VerifyResult.parse({
      card_id: CARD,
      base_commit: base,
      head_commit: base,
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
      duration_ms: 10,
      verified_at: 500,
    });
    withStore((s) => {
      s.addReviewCap(CARD, "fix");
      s.putVerification(
        {
          card_id: CardId.parse(CARD),
          base_commit: base,
          tree_id: tree,
          passed: true,
          verified_at: 500,
          result,
        },
        "static",
      );
    });
    clock.advance(1);
    return cli(["review", "--card", CARD, "--project", "p1", "--repo", repo.dir, "--json"]);
  }
  const dispute = () => {
    clock.advance(1);
    return cli([
      "review",
      "reply",
      "--card",
      CARD,
      "--repo",
      repo.dir,
      "--finding",
      "F1",
      "--disputed",
      "the second argument is summed",
    ]);
  };
  /** Three reviews with a `disputed` reply after the first two. */
  async function dispatch() {
    const first = await review();
    expect(first.out).toContain("FAIL");
    expect((await dispute()).code).toBe(EXIT_OK);
    await review();
    expect((await dispute()).code).toBe(EXIT_OK);
    return review();
  }
  const events = () => withStore((s) => s.eventsOfKind("review.arbiter").map((e) => e.data));
  const findings = (): { disposition: string; arbiter?: { model: string } }[] =>
    withStore((s) => JSON.parse(s.reviewVerdictsForCard(CARD).at(-1)?.findings ?? "[]"));
  return { dispatch, dispute, review, events, findings, arbiterCalls };
}

describe("a disputed finding with Codex missing", () => {
  test("a Claude arbiter on another model closes it", async () => {
    const t = await setup({ holds: false, model: "claude-sonnet-5-5" });
    await t.dispatch();
    expect(t.events()).toHaveLength(1);
    expect(t.events()[0]).toMatchObject({
      tool: "claude",
      outcome: "closed",
      model: "claude-sonnet-5-5",
      reviewer_model: REVIEWER_MODEL,
    });
    expect(t.findings()[0]).toMatchObject({
      disposition: "decided",
      arbiter: { model: "claude-sonnet-5-5" },
    });
  });

  test("holds: true keeps it blocking and a further dispute is refused", async () => {
    const t = await setup({ holds: true, model: "claude-sonnet-5-5" });
    await t.dispatch();
    expect(t.events()[0]).toMatchObject({ tool: "claude", outcome: "held" });
    expect(t.findings()[0]?.disposition).toBe("blocking");
    expect((await t.dispute()).code).not.toBe(EXIT_OK);
  });

  test("an arbiter on the reviewer's own model settles nothing", async () => {
    const t = await setup({ holds: false, model: REVIEWER_MODEL });
    await t.dispatch();
    expect(t.events()[0]).toMatchObject({ tool: "claude", outcome: "failed" });
    expect(String(t.events()[0]?.reason)).toContain(REVIEWER_MODEL);
    expect(t.findings()[0]).toMatchObject({ disposition: "blocking" });
    expect(t.findings()[0]?.arbiter).toBeUndefined();
  });
});
