import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  type CliDeps,
  EXIT_FAIL,
  EXIT_OK,
  EXIT_REVIEW_CAP_REACHED,
  EXIT_REVIEW_NO_VERDICT,
  EXIT_REVIEW_NO_VERDICT_LIMIT,
  EXIT_REVIEW_RATE_LIMITED,
  EXIT_USAGE,
} from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { codexReviewerWith } from "../../../src/gates/review/codex.ts";
import type {
  ReviewerError,
  ReviewerFactory,
  ReviewerReply,
} from "../../../src/gates/review/reviewer.ts";
import { Finding, Verdict } from "../../../src/gates/review/verdict.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { claudeReviewerWith } from "../../../src/sessions/claude/reviewer.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { VerifyResult } from "../../../src/verify/verify.ts";
import { budget } from "../../helpers/budget.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

// The default covers 7 review calls. Each costs 3 git children for the key; 5 of them also read
// the change, about 9 children each. Seeding rounds reads the key once more (3). With a setup
// of 9: 21 + 45 + 3 + 9 = 78, rounded up to 80. The tests that use a whole budget set their own.
setDefaultTimeout(budget({ git: 80 }));

// The tests run at once, and the end of one removes the plain temp dirs of all of them:
// each test's dirs are kept until the file ends.
const own = () => lastingTempDir("devd-review-", () => {});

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

const BASE_SUM = "export function add(a: number, b: number): number {\n  return 0;\n}\n";
const DEFECT_SUM = "export function add(a: number, b: number): number {\n  return a - b;\n}\n";
const FIXED_SUM = "export function add(a: number, b: number): number {\n  return a + b;\n}\n";

const CARD_GOAL = "add() returns the sum of its two arguments.";

const EXTRA = {
  criterion_ref: null,
  decided_ref: null,
  prior_ref: null,
  caused_by_fix: false,
  unrequested_edit: false,
  evidence: null,
  also: [],
};

const DEFECT: Finding = {
  severity: "major",
  file: "src/sum.ts",
  line: 2,
  problem: "add() subtracts b instead of adding it",
  fix: "return a + b",
  ...EXTRA,
};

const USAGE = {
  input_tokens: 900,
  cache_read_tokens: 100,
  cache_creation_tokens: 0,
  output_tokens: 50,
};

function reply(verdict: unknown): ReviewerReply {
  return { message: JSON.stringify(verdict), usage: USAGE };
}

/** A reviewer that reads the inlined code: FAIL while it holds the seeded defect. */
function readsTheCode(prompt: string) {
  // A defect an earlier round listed is the same one: from review 3 a new finding is parked.
  const prior_ref = prompt.includes('"id": "F1"') ? "F1" : null;
  return ok(
    // The code at HEAD, not the diff: a delta diff shows the removed defect line too.
    (prompt.split("## Changed files at HEAD")[1] ?? "").includes("return a - b;")
      ? reply({ verdict: "FAIL", findings: [{ ...DEFECT, prior_ref }] })
      : reply({ verdict: "PASS", findings: [] }),
  );
}

const Out = z.looseObject({ outcome: z.string() });

type VerifyKey = { readonly card: string; readonly base: string; readonly tree: string };

async function setup(description = CARD_GOAL, reviewerFactory?: ReviewerFactory) {
  const home = own();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const tracker = new FakeTracker([{ id: "todo", name: "Todo" }]);
  tracker.put("A-1", "Todo", "Make add() add", description);
  const { factory } = fakeFactory({ one: tracker });
  const repo = await GitRepo.create({ "src/sum.ts": BASE_SUM, "README.md": "sum\n" }, own());
  await repo.git(["checkout", "-q", "-b", "work"]);
  repo.write("src/sum.ts", DEFECT_SUM);
  await repo.commitAll("implement add");
  // The card worktree `raise-cap` reads the branch diff from.
  await repo.git([
    "worktree",
    "add",
    "-q",
    "-b",
    "devd/A-1",
    join(repo.dir, ".devd", "worktrees", "A-1"),
    "main",
  ]);
  const reviewer = new FakeReviewer(readsTheCode);
  const clock = new SupervisedClock(1_000);
  const dbPath = join(home, ".devd", "devd.db");
  async function cli(argv: readonly string[]) {
    let out = "";
    let errText = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, DEVD_TEST_KEY_ONE: "sentinel-value-one" },
      cwd: repo.dir,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        errText += t;
      },
      which: () => null,
      tracker: factory,
      reviewer: reviewerFactory ?? reviewer.factory(),
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("these tests never start a session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("these tests never ship");
      },
      readStdin: async () => "",
    };
    const code = await main(argv, deps);
    return { code, out, err: errText };
  }
  const reviewCli = () =>
    cli(["review", "--card", "A-1", "--project", "p1", "--repo", repo.dir, "--json"]);
  /** The key a review of HEAD uses: the merge base with origin/main (else main), and the tree. */
  async function currentKey() {
    // for-each-ref prints nothing for a missing ref; a git failure still throws.
    const remote = await repo.git([
      "for-each-ref",
      "--format=%(refname)",
      "refs/remotes/origin/main",
    ]);
    const base = await repo.git(["merge-base", remote === "" ? "main" : "origin/main", "HEAD"]);
    return { card: "A-1", base, tree: await repo.git(["rev-parse", "HEAD^{tree}"]) };
  }
  /** A review of HEAD after a PASS `devd verify`, unless the test stored a result itself. */
  let reviewCalls = 0;
  /** Gets HEAD ready for a review call: a change after the first call, and its PASS verify. */
  const prepare = async () => {
    // A call on the tree of an earlier FAIL round is refused, so each later call commits a change.
    if (reviewCalls++ > 0) {
      // A change that touches the defect line, while there is one, so a delta review may block on it.
      const sum = readFileSync(join(repo.dir, "src/sum.ts"), "utf8");
      if (sum.includes("a - b;")) {
        repo.write(
          "src/sum.ts",
          sum
            .replace(/a - b;.*/, `a - b; // ${reviewCalls}`)
            .replace(/\}\n$/, `} // ${reviewCalls}\n`),
        );
      } else repo.write(`bump-${reviewCalls}.txt`, `${reviewCalls}\n`);
      await repo.commitAll(`change ${reviewCalls}`);
    }
    const key = await currentKey();
    const stored = withStore((s) =>
      s.getVerification(CardId.parse(key.card), key.base, key.tree, "static"),
    );
    if (stored === null) storeVerification(key, { class: "fix_check", reason: null });
  };
  const review = async () => {
    await prepare();
    return reviewCli();
  };
  const raiseCap = () => cli(["review", "raise-cap", "A-1"]);
  function events(kind: string) {
    const store = Store.open(dbPath, new FakeClock());
    if (!store.ok) throw new Error(store.error.kind);
    try {
      return store.value.listEvents().filter((e) => e.kind === kind);
    } finally {
      store.value.close();
    }
  }
  /** Persists a `devd verify` result through the real store, as `devd verify` does. */
  function storeVerification(
    key: VerifyKey,
    check: { class: string; reason: string | null },
    passed = true,
    stage: "static" | "full" = "static",
  ) {
    const store = Store.open(dbPath, new FakeClock(500));
    if (!store.ok) throw new Error(store.error.kind);
    const result = VerifyResult.parse({
      card_id: key.card,
      base_commit: key.base,
      head_commit: key.base,
      tree_id: key.tree,
      passed,
      error_code: null,
      detail: null,
      class: check.class,
      reason: check.reason,
      fix_check: null,
      base_outcomes: null,
      head_outcomes: null,
      attempt: 1,
      duration_ms: 10,
      verified_at: 500,
    });
    try {
      store.value.putVerification(
        {
          card_id: CardId.parse(key.card),
          base_commit: key.base,
          tree_id: key.tree,
          passed,
          verified_at: 500,
          result,
        },
        stage,
      );
    } finally {
      store.value.close();
    }
  }
  /** Opens the store, runs `fn` and closes it again. */
  function withStore<T>(fn: (store: Store) => T): T {
    const store = Store.open(dbPath, new FakeClock(700));
    if (!store.ok) throw new Error(store.error.kind);
    try {
      return fn(store.value);
    } finally {
      store.value.close();
    }
  }
  return {
    home,
    repo,
    reviewer,
    clock,
    review,
    reviewCli,
    prepare,
    cli,
    currentKey,
    raiseCap,
    events,
    storeVerification,
    withStore,
  };
}

function json(out: string) {
  return Out.parse(JSON.parse(out));
}

describe.concurrent("devd review against a fake Reviewer", () => {
  test("Claude code review sends the schema and stores the structured defect verdict", async () => {
    const seen: string[][] = [];
    const reviewerFactory = claudeReviewerWith(async (request) => {
      seen.push([...(request.args ?? [])]);
      return ok({
        pid: 1,
        exitCode: 0,
        signal: null,
        timedOut: false,
        stderr: "",
        truncated: false,
        durationMs: 0,
        // devd review gives claude a checkout, so the answer is the final event of a stream.
        stdout: JSON.stringify({
          type: "result",
          result: "see structured output",
          structured_output: { verdict: "FAIL", findings: [DEFECT] },
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
      });
    });
    const t = await setup(CARD_GOAL, reviewerFactory);
    const result = await t.review();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("--json-schema");
    expect(result.code).toBe(EXIT_FAIL);
    expect(json(result.out)).toMatchObject({
      outcome: "verdict",
      verdict: "FAIL",
      findings: [{ problem: DEFECT.problem }],
    });
    expect(t.withStore((s) => s.reviewVerdictsForCard("A-1")).at(-1)?.verdict).toBe("FAIL");
  });

  test("a seeded defect gives a schema-valid FAIL naming its file and line; the repaired change gives PASS", async () => {
    const t = await setup();
    const failed = await t.review();
    expect(failed.code).toBe(EXIT_FAIL);
    const failure = json(failed.out);
    expect(failure.outcome).toBe("verdict");
    const failVerdict = z
      .strictObject({
        verdict: z.literal("FAIL"),
        findings: z.array(Finding.extend({ id: z.string(), disposition: z.literal("blocking") })),
      })
      .parse({ verdict: failure.verdict, findings: failure.findings });
    expect(failVerdict.findings).toEqual([{ ...DEFECT, id: "F1", disposition: "blocking" }]);

    t.repo.write("src/sum.ts", FIXED_SUM);
    await t.repo.commitAll("fix add");
    const passed = await t.review();
    expect(passed.code).toBe(EXIT_OK);
    const pass = json(passed.out);
    expect(Verdict.parse({ verdict: pass.verdict, findings: pass.findings })).toEqual({
      verdict: "PASS",
      findings: [],
    });
    expect(t.reviewer.prompts).toHaveLength(2);
  });

  test("a malformed Decided block is refused before the reviewer, with no round used", async () => {
    const bad = await setup(`${CARD_GOAL}\n\n## Decided\n- prose, not an entry`);
    const refused = await bad.review();
    expect(refused.code).not.toBe(EXIT_OK);
    expect(refused.err + refused.out).toContain("malformed Decided section");
    expect(bad.reviewer.prompts).toEqual([]);
    expect(bad.withStore((s) => s.reviewBudget("A-1"))).toMatchObject({
      rounds_used: 0,
      no_verdict_attempts: 0,
    });
    const entry = "D1 | scope: any | topic: naming | reason: owner chose it";
    const good = await setup(`${CARD_GOAL}\n\n## Decided\n- ${entry}`);
    await good.review();
    expect(good.reviewer.prompts).toHaveLength(1);
  });

  test("the prompt inlines the card, the diff and the code, with the review rules", async () => {
    const t = await setup();
    await t.review();
    const prompt = t.reviewer.prompts[0] ?? "";
    expect(prompt).toContain("A-1");
    expect(prompt).toContain("Make add() add");
    expect(prompt).toContain(CARD_GOAL);
    expect(prompt).toContain("-  return 0;");
    expect(prompt).toContain("+  return a - b;");
    expect(prompt).toContain(DEFECT_SUM);
    expect(prompt).toContain("against the card's goal only");
    expect(prompt).toContain("Do not re-raise");
    expect(prompt).toContain("`prior_findings` lists every earlier finding");
  });

  test("the prompt the stub model receives holds the load rule", async () => {
    const t = await setup();
    await t.review();
    const prompt = t.reviewer.prompts[0] ?? "";
    expect(prompt).toContain("Raise a finding for a test that the diff adds or changes");
    expect(prompt).toContain("or races a real process without a stated reason");
    expect(prompt).toContain("A real wait with a one-line reason in the test is not a finding");
  });

  test("a re-review carries the previous findings and asks to check the fixes only", async () => {
    const t = await setup();
    await t.review();
    t.repo.write("src/sum.ts", FIXED_SUM);
    await t.repo.commitAll("fix add");
    await t.review();
    const first = t.reviewer.prompts[0] ?? "";
    const second = t.reviewer.prompts[1] ?? "";
    expect(first).not.toContain(DEFECT.problem);
    expect(second).toContain(DEFECT.problem);
    expect(second).toContain('"checking_fixes": true');
  });

  test("a no_behaviour reason stored by devd verify appears in the review prompt", async () => {
    const t = await setup();
    const base = await t.repo.git(["rev-parse", "main"]);
    const tree = await t.repo.git(["rev-parse", "HEAD^{tree}"]);
    const reason = "renames a local variable; no behaviour changes";
    t.storeVerification({ card: "A-1", base, tree }, { class: "no_behaviour", reason });
    await t.review();
    const prompt = t.reviewer.prompts[0] ?? "";
    expect(prompt).toContain("Verification class: no_behaviour");
    expect(prompt).toContain(`Reason: ${reason}`);
  });

  test("a verify result under another card, base or tree is not used", async () => {
    const t = await setup();
    const base = await t.repo.git(["rev-parse", "main"]);
    const tree = await t.repo.git(["rev-parse", "HEAD^{tree}"]);
    const other = "0".repeat(40);
    const reason = "a reason stored under another key";
    t.storeVerification({ card: "A-2", base, tree }, { class: "no_behaviour", reason });
    t.storeVerification({ card: "A-1", base: other, tree }, { class: "no_behaviour", reason });
    t.storeVerification({ card: "A-1", base, tree: other }, { class: "no_behaviour", reason });
    await t.review();
    expect(t.reviewer.prompts[0]).not.toContain(reason);
    expect(t.reviewer.prompts[0]).not.toContain("Verification class");
  });

  test("a fix_check result adds no no_behaviour note", async () => {
    const t = await setup();
    const base = await t.repo.git(["rev-parse", "main"]);
    const tree = await t.repo.git(["rev-parse", "HEAD^{tree}"]);
    t.storeVerification({ card: "A-1", base, tree }, { class: "fix_check", reason: null });
    await t.review();
    expect(t.reviewer.prompts[0]).not.toContain("no_behaviour:");
    expect(t.reviewer.prompts[0]).not.toContain("Verification class");
  });

  test("the base follows devd verify: the merge base with origin/main when that ref exists", async () => {
    const t = await setup();
    const first = await t.repo.git(["rev-parse", "HEAD"]);
    t.repo.write("README.md", "sum, again\n");
    await t.repo.commitAll("second commit");
    // origin/main has the branch's first commit; local main does not.
    await t.repo.git(["update-ref", "refs/remotes/origin/main", first]);
    const tree = await t.repo.git(["rev-parse", "HEAD^{tree}"]);
    const reason = "keyed by the merge base with origin/main";
    t.storeVerification({ card: "A-1", base: first, tree }, { class: "no_behaviour", reason });
    const res = await t.review();
    expect(json(res.out)).toMatchObject({ base_commit: first });
    expect(t.reviewer.prompts[0]).toContain(reason);
  });
});

/** What a refusal says, by code: the table texts of src/cli/review.ts, copied here. */
const REFUSAL_TEXT: Record<string, { valid: string; next: string }> = {
  "cap-reached": {
    valid: "a card inside its fix-round cap",
    next: "run devd stuck once and end your turn; do not run devd review again until the cap is raised",
  },
  "rebase-cap-reached": {
    valid: "a card inside its rebase-review cap",
    next: "ask the TL to run devd review raise-cap A-1, or report the card as blocked to the TL",
  },
  "no-verify-pass": {
    valid: "a PASS devd verify result for this base and tree",
    next: "run devd verify in this worktree, then devd review --card A-1 again",
  },
  "no-verdict-limit": {
    valid: "a review call that ends with a verdict",
    next: "report the card as blocked to the TL; raise-cap does not reset this count",
  },
};

/**
 * A refused review, in both outputs: the JSON keeps its keys and adds the four of the
 * refusal; the text's first line is the whole refusal, with the JSON's own detail.
 */
async function expectRefusal(t: Awaited<ReturnType<typeof setup>>, code: string, exit: number) {
  const { valid, next } = REFUSAL_TEXT[code] ?? { valid: "", next: "" };
  expect(valid).not.toBe("");
  const asJson = await t.reviewCli();
  expect(asJson.code).toBe(exit);
  const obj = json(asJson.out);
  expect(obj).toMatchObject({ outcome: "refused", reason: code, code, valid, next });
  const detail = z.object({ detail: z.string() }).parse(obj).detail;
  expect(detail).not.toBe("");
  const asText = await t.cli(["review", "--card", "A-1", "--project", "p1", "--repo", t.repo.dir]);
  expect(asText.code).toBe(exit);
  expect(asText.out.split("\n")[0]).toBe(
    code === "cap-reached"
      ? `refused cap-reached: ${next}`
      : `refused ${code}: ${detail}. Valid: ${valid}. Next: ${next}`,
  );
}

describe.concurrent("devd review: needs a PASS verify for the key", () => {
  async function expectRefused(t: Awaited<ReturnType<typeof setup>>) {
    const res = await t.reviewCli();
    expect(res.code).toBe(EXIT_REVIEW_CAP_REACHED);
    expect(json(res.out)).toMatchObject({ outcome: "refused", reason: "no-verify-pass" });
    expect(t.reviewer.prompts).toEqual([]);
    expect(t.withStore((s) => s.reviewBudget("A-1"))).toMatchObject({
      rounds_used: 0,
      no_verdict_attempts: 0,
    });
  }

  test("no verify result: refused with no-verify-pass, no checker call, no round", async () => {
    const t = await setup();
    await expectRefused(t);
    const text = await t.cli(["review", "--card", "A-1", "--project", "p1", "--repo", t.repo.dir]);
    expect(text.code).toBe(EXIT_REVIEW_CAP_REACHED);
    expect(text.out).toStartWith("refused no-verify-pass");
    expect(text.out).toContain("run devd verify");
    await expectRefusal(t, "no-verify-pass", EXIT_REVIEW_CAP_REACHED);
  });

  test("a verify result that did not pass is refused the same way", async () => {
    const t = await setup();
    t.storeVerification(await t.currentKey(), { class: "fix_check", reason: null }, false);
    await expectRefused(t);
  });

  test("a full PASS without a stage 1 PASS is refused: review needs the static result", async () => {
    const t = await setup();
    t.storeVerification(await t.currentKey(), { class: "fix_check", reason: null }, true, "full");
    await expectRefused(t);
  });

  test("a PASS verify at another base or at another tree does not count", async () => {
    const other = "0".repeat(40);
    for (const change of [{ base: other }, { tree: other }]) {
      const t = await setup();
      t.storeVerification(
        { ...(await t.currentKey()), ...change },
        { class: "fix_check", reason: null },
      );
      await expectRefused(t);
    }
  });

  test("with a PASS verify for the key, the review runs", async () => {
    const t = await setup();
    t.storeVerification(await t.currentKey(), { class: "fix_check", reason: null });
    const res = await t.reviewCli();
    expect(json(res.out)).toMatchObject({ outcome: "verdict", round: 1 });
    expect(t.reviewer.prompts).toHaveLength(1);
  });
});

describe.concurrent("devd review: round cap", () => {
  test("a second review after a cap-reached refusal is refused with no new review run", async () => {
    const t = await setup();
    for (let round = 1; round <= 9; round++) await t.review();
    const before = t.withStore((s) => s.reviewBudget("A-1"));
    const NEXT =
      "run devd stuck once and end your turn; do not run devd review again until the cap is raised";
    for (let call = 1; call <= 2; call++) {
      const text = await t.cli([
        "review",
        "--card",
        "A-1",
        "--project",
        "p1",
        "--repo",
        t.repo.dir,
      ]);
      expect(text.code).toBe(EXIT_REVIEW_CAP_REACHED);
      expect(text.out.split("\n")[0]).toBe(`refused cap-reached: ${NEXT}`);
    }
    expect(t.reviewer.prompts).toHaveLength(9);
    expect(t.withStore((s) => s.reviewBudget("A-1"))).toEqual(before);
  });

  // 17 review calls (13 with a verdict) need more than the file default of 80 git children.
  test(
    "nine fix rounds run with no raise, the tenth is refused with the cap reason; each raise-cap adds three rounds",
    async () => {
      const t = await setup();
      for (let round = 1; round <= 9; round++) {
        const res = await t.review();
        expect(res.code).toBe(EXIT_FAIL);
        expect(json(res.out)).toMatchObject({ outcome: "verdict", round, cap: 9 });
      }
      expect(t.events("review.cap-raised")).toEqual([]);
      const refused = await t.review();
      expect(refused.code).toBe(EXIT_REVIEW_CAP_REACHED);
      expect(json(refused.out)).toMatchObject({ outcome: "refused", reason: "cap-reached" });
      await expectRefusal(t, "cap-reached", EXIT_REVIEW_CAP_REACHED);
      expect(t.reviewer.prompts).toHaveLength(9);

      const raised = await t.raiseCap();
      expect(raised.code).toBe(EXIT_OK);
      expect(raised.out).toBe("raised the review cap for A-1 to 12 fix rounds\n");
      for (let round = 10; round <= 12; round++) {
        const res = await t.review();
        expect(res.code).toBe(EXIT_FAIL);
        expect(json(res.out)).toMatchObject({ outcome: "verdict", round, cap: 12 });
      }
      const thirteenth = await t.review();
      expect(thirteenth.code).toBe(EXIT_REVIEW_CAP_REACHED);
      expect(json(thirteenth.out)).toMatchObject({
        outcome: "refused",
        reason: "cap-reached",
        cap: 12,
      });

      const again = await t.raiseCap();
      expect(again.code).toBe(EXIT_OK);
      expect(again.out).toBe("raised the review cap for A-1 to 15 fix rounds\n");
      expect(t.events("review.cap-raised").map((e) => e.data)).toEqual([
        { card: "A-1", cap: 12, budget: "fix" },
        { card: "A-1", cap: 15, budget: "fix" },
      ]);
      expect(json((await t.review()).out)).toMatchObject({
        outcome: "verdict",
        round: 13,
        cap: 15,
      });
      expect(t.reviewer.prompts).toHaveLength(13);
    },
    budget({ git: 230 }),
  );

  test("raise-cap stops at 30 fix rounds and its help has no once per card", async () => {
    const t = await setup();
    for (let cap = 12; cap <= 30; cap += 3) {
      expect((await t.raiseCap()).out).toBe(`raised the review cap for A-1 to ${cap} fix rounds\n`);
    }
    const limit = await t.raiseCap();
    expect(limit.code).toBe(EXIT_REVIEW_CAP_REACHED);
    expect(limit.err).toBe(
      "refused review-cap-limit: the fix-round cap for A-1 is 30 rounds, the hard limit; report the card as blocked to the TL\n",
    );
    expect(t.events("review.cap-raised")).toHaveLength(7);
    const help = await t.cli(["review", "--help"]);
    expect(help.out + help.err).not.toContain("once per card");
  });

  test("raise-cap with a malformed card id exits with the usage code", async () => {
    const t = await setup();
    const res = await t.cli(["review", "raise-cap", "not-a-card"]);
    expect(res.code).toBe(EXIT_USAGE);
  });
});

describe.concurrent("devd review: attempts without a verdict", () => {
  const RATE_LIMITED = "exceeded retry limit, last status: 429 Too Many Requests";

  test("a rate-limited call exits 6 and uses no attempt, no round and no verdict row", async () => {
    const t = await setup();
    t.reviewer.respond = () => err({ kind: "process-failed", detail: RATE_LIMITED, usage: null });
    const key = await t.currentKey();
    t.storeVerification(key, { class: "fix_check", reason: null });
    const before = t.withStore((s) => s.reviewBudget("A-1"));
    const res = await t.reviewCli();
    expect(res.code).toBe(6);
    expect(res.code).toBe(EXIT_REVIEW_RATE_LIMITED);
    expect(json(res.out)).toEqual({
      outcome: "rate-limited",
      card: "A-1",
      // With no Codex login in the test home, the default list is Claude alone.
      reason: `process-failed: ${RATE_LIMITED}`,
    });
    expect(t.withStore((s) => s.reviewBudget("A-1"))).toEqual(before);
    expect(t.withStore((s) => s.latestReviewVerdictForCard("A-1"))).toBeNull();
    const calls = t.events("review.call");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.data).toMatchObject({ card: "A-1", outcome: "rate-limited" });
    const text = await t.cli(["review", "--card", "A-1", "--project", "p1", "--repo", t.repo.dir]);
    expect(text.code).toBe(6);
    expect(text.out).toBe(
      "rate limited: wait one minute and call again; no attempt or round was used\n",
    );
  });

  test("five rate-limited calls leave no attempt used, and the next ordinary failure is attempt 1", async () => {
    const t = await setup();
    t.reviewer.respond = () => err({ kind: "process-failed", detail: RATE_LIMITED, usage: null });
    for (let i = 0; i < 5; i++) {
      expect((await t.review()).code).toBe(6);
    }
    expect(t.withStore((s) => s.reviewBudget("A-1")).no_verdict_attempts).toBe(0);
    t.reviewer.respond = () => err({ kind: "no-message", detail: "empty", usage: null });
    const res = await t.review();
    expect(res.code).toBe(EXIT_REVIEW_NO_VERDICT);
    expect(json(res.out)).toMatchObject({ outcome: "no-verdict", attempt: 1 });
  });

  test("a forbidden tool call counts as one no-verdict attempt, with no verdict or approval", async () => {
    const t = await setup();
    const stdout = `${JSON.stringify({ type: "error", message: "unsupported call: exec" })}\n`;
    const signals: string[] = [];
    const clock = new FakeClock();
    const codexReviewer = codexReviewerWith(
      (_req, deps) => {
        deps.onSpawn?.(7000);
        deps.onStdout?.(stdout);
        return Promise.resolve(
          ok({
            pid: 7000,
            exitCode: null,
            signal: "SIGTERM",
            timedOut: false,
            stdout,
            stderr: "",
            truncated: false,
            durationMs: 0,
          }),
        );
      },
      { signal: (_pgid, signal) => void signals.push(signal), alive: () => false },
    )({ clock, logger: new MemoryLogger(clock), model: "latest", tool: "codex" });
    t.reviewer.review = (prompt) => codexReviewer.review(prompt);
    const res = await t.review();
    expect(res.code).toBe(EXIT_REVIEW_NO_VERDICT);
    expect(json(res.out)).toMatchObject({ outcome: "no-verdict", attempt: 1 });
    expect(signals).toEqual(["SIGTERM"]);
    expect(t.withStore((s) => s.reviewBudget("A-1")).no_verdict_attempts).toBe(1);
    expect(t.withStore((s) => s.latestReviewVerdictForCard("A-1"))).toBeNull();
    const calls = t.events("review.call");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.data).toMatchObject({
      outcome: "no-verdict",
      reason: "process-failed: forbidden tool call: error event, tool exec",
    });
  });

  test("a process error, a timeout and a schema-invalid verdict each count; the fourth is refused, raise-cap does not reset", async () => {
    const t = await setup();
    const answers: Result<ReviewerReply, ReviewerError>[] = [
      err({ kind: "process-failed", detail: "exit code 1", usage: null }),
      err({ kind: "timed-out", detail: "no answer in 900000 ms", usage: null }),
      // An unknown verdict word fails the schema.
      ok(reply({ verdict: "MAYBE", findings: [] })),
    ];
    for (const [i, answer] of answers.entries()) {
      t.reviewer.respond = () => answer;
      const res = await t.review();
      expect(res.code).toBe(EXIT_REVIEW_NO_VERDICT);
      expect(json(res.out)).toMatchObject({ outcome: "no-verdict", attempt: i + 1 });
    }
    t.reviewer.respond = readsTheCode;
    expect((await t.raiseCap()).code).toBe(EXIT_OK);
    const refused = await t.review();
    expect(refused.code).toBe(EXIT_REVIEW_NO_VERDICT_LIMIT);
    expect(json(refused.out)).toMatchObject({ outcome: "refused", reason: "no-verdict-limit" });
    await expectRefusal(t, "no-verdict-limit", EXIT_REVIEW_NO_VERDICT_LIMIT);
    expect(t.reviewer.prompts).toHaveLength(3);
  });

  test("a verdict that fails schema validation counts as an attempt and uses no fix round", async () => {
    const t = await setup();
    t.reviewer.respond = () => ok({ message: "looks fine to me", usage: USAGE });
    expect((await t.review()).code).toBe(EXIT_REVIEW_NO_VERDICT);
    t.reviewer.respond = () =>
      ok(reply({ verdict: "FAIL", findings: [{ ...DEFECT, line: "two" }] }));
    expect((await t.review()).code).toBe(EXIT_REVIEW_NO_VERDICT);
    t.reviewer.respond = readsTheCode;
    for (let round = 1; round <= 3; round++) {
      expect(json((await t.review()).out)).toMatchObject({ outcome: "verdict", round });
    }
    const calls = t.events("review.call").map((e) => e.data.outcome);
    expect(calls).toEqual(["no-verdict", "no-verdict", "FAIL", "FAIL", "FAIL"]);
  });
});

describe.concurrent("devd review: logging", () => {
  test("each call is logged with card, round, outcome, duration and token usage", async () => {
    const t = await setup();
    t.reviewer.respond = (prompt) => {
      t.clock.advance(4_200);
      return readsTheCode(prompt);
    };
    await t.review();
    t.reviewer.respond = () => {
      t.clock.advance(1_000);
      return err({ kind: "process-failed", detail: "exit code 1", usage: null });
    };
    await t.review();
    expect(t.events("review.call").map((e) => e.data)).toEqual([
      expect.objectContaining({
        card: "A-1",
        round: 1,
        outcome: "FAIL",
        duration_ms: 4_200,
        ...USAGE,
      }),
      expect.objectContaining({
        card: "A-1",
        round: 2,
        outcome: "no-verdict",
        reason: "process-failed: exit code 1",
        duration_ms: 1_000,
        input_tokens: null,
        output_tokens: null,
      }),
    ]);
  });
});

/** Stores FAIL verdicts that used rebase-review rounds `from` to `to`, as reviews would. */
async function seedRebaseRounds(t: Awaited<ReturnType<typeof setup>>, from: number, to: number) {
  const key = await t.currentKey();
  t.withStore((s) => {
    for (let round = from; round <= to; round++) {
      s.recordReviewVerdict({
        card_id: key.card,
        base_commit: key.base,
        head_tree: key.tree,
        round,
        verdict: "FAIL",
        findings: "[]",
        rebase_review: true,
      });
    }
  });
}

describe.concurrent("devd review: the rebase-review budget", () => {
  test(
    "after the normal rounds, a rebased card gets ten rebase-review verdicts; an eleventh is refused and earlier verdicts and counters stay",
    async () => {
      const t = await setup();
      t.reviewer.respond = () => err({ kind: "timed-out", detail: "no answer", usage: null });
      expect((await t.review()).code).toBe(EXIT_REVIEW_NO_VERDICT);
      t.reviewer.respond = readsTheCode;
      for (let round = 1; round <= 9; round++) {
        expect(json((await t.review()).out)).toMatchObject({ round, budget: "normal" });
      }
      expect((await t.review()).code).toBe(EXIT_REVIEW_CAP_REACHED);
      const before = t.withStore((s) => s.reviewBudget("A-1"));
      expect(before).toMatchObject({
        rounds_used: 9,
        no_verdict_attempts: 1,
        rebase_rounds_used: 0,
      });

      // What devd ship records when it rebases the card.
      t.withStore((s) => s.markRebased("A-1"));
      // Nine rebase-review rounds are used: stored, not run, to keep the test fast.
      await seedRebaseRounds(t, 1, 9);
      const tenth = await t.review();
      expect(tenth.code).toBe(EXIT_FAIL);
      expect(json(tenth.out)).toMatchObject({
        outcome: "verdict",
        round: 10,
        cap: 10,
        budget: "rebase",
      });
      const eleventh = await t.review();
      expect(eleventh.code).toBe(EXIT_REVIEW_CAP_REACHED);
      expect(json(eleventh.out)).toMatchObject({
        outcome: "refused",
        reason: "rebase-cap-reached",
      });
      expect(json(eleventh.out)).toMatchObject({
        code: "rebase-cap-reached",
        valid: REFUSAL_TEXT["rebase-cap-reached"]?.valid,
        next: REFUSAL_TEXT["rebase-cap-reached"]?.next,
      });
      expect(t.reviewer.prompts).toHaveLength(11);

      const after = t.withStore((s) => s.reviewBudget("A-1"));
      expect(after).toEqual({ ...before, rebase_rounds_used: 10, rebased_at: 700 });

      const raised = await t.raiseCap();
      expect(raised.code).toBe(EXIT_OK);
      expect(raised.out).toBe("raised the rebase-review cap for A-1 to 13 rebase-review rounds\n");
      const eleventhAgain = await t.review();
      expect(eleventhAgain.code).toBe(EXIT_FAIL);
      expect(json(eleventhAgain.out)).toMatchObject({
        outcome: "verdict",
        round: 11,
        cap: 13,
        budget: "rebase",
      });
      expect(t.events("review.cap-raised").map((e) => e.data)).toEqual([
        { card: "A-1", cap: 13, budget: "rebase" },
      ]);
      for (let i = 0; i < 6; i++) expect((await t.raiseCap()).code).toBe(EXIT_OK);
      const limit = await t.raiseCap();
      expect(limit.code).toBe(EXIT_REVIEW_CAP_REACHED);
      expect(limit.err).toBe(
        "refused review-cap-limit: the rebase-review cap for A-1 is 30 rounds, the hard limit; report the card as blocked to the TL\n",
      );
      expect(t.events("review.cap-raised")).toHaveLength(7);
      expect(t.events("review.call").map((e) => e.data.outcome)).toEqual([
        "no-verdict",
        ...Array.from({ length: 11 }, () => "FAIL"),
      ]);
      const kept = t.withStore((s) => s.latestReviewVerdictForCard("A-1"));
      expect(kept).toMatchObject({ round: 11, rebase_review: true });
    },
    budget({ git: 210 }),
  );

  test("a hand rebase moves the card to the rebase budget with no store edit", async () => {
    const t = await setup();
    for (let round = 1; round <= 2; round++) {
      expect(json((await t.review()).out)).toMatchObject({ round, budget: "normal" });
    }
    // Rebase the work branch by hand onto a new main commit.
    await t.repo.git(["checkout", "-q", "main"]);
    t.repo.write("README.md", "sum, moved\n");
    await t.repo.commitAll("move main");
    await t.repo.git(["checkout", "-q", "work"]);
    await t.repo.git(["rebase", "main"]);

    const res = await t.review();
    expect(json(res.out)).toMatchObject({
      outcome: "verdict",
      round: 1,
      cap: 10,
      budget: "rebase",
    });
    expect(t.withStore((s) => s.reviewBudget("A-1"))).toMatchObject({
      rounds_used: 2,
      rebase_rounds_used: 1,
      rebased_at: null,
    });
    await seedRebaseRounds(t, 2, 10);
    const next = await t.review();
    expect(json(next.out)).toMatchObject({ outcome: "refused", reason: "rebase-cap-reached" });
    await expectRefusal(t, "rebase-cap-reached", EXIT_REVIEW_CAP_REACHED);
  });
});

describe.concurrent("devd review: the reviewer model", () => {
  test("the factory gets the machine config's review_model, or latest when it is absent", async () => {
    const t = await setup();
    await t.review();
    writeFileSync(
      join(t.home, ".devd", "config.json"),
      JSON.stringify({ ...config, review_model: "other-model" }),
    );
    await t.review();
    writeFileSync(
      join(t.home, ".devd", "config.json"),
      JSON.stringify({ ...config, review_model: "third-model" }),
    );
    await t.review();
    // The default list is Claude alone in a home with no Codex login; a set review_model keeps its Codex backup.
    expect(t.reviewer.modelsGiven).toEqual([
      "latest",
      "other-model",
      "latest",
      "third-model",
      "latest",
    ]);
  });

  test("the factory gets tool claude without review_tool, and codex when the config sets it", async () => {
    const t = await setup();
    await t.review();
    writeFileSync(
      join(t.home, ".devd", "config.json"),
      JSON.stringify({ ...config, review_model: "other-model", review_tool: "codex" }),
    );
    await t.review();
    expect(t.reviewer.toolsGiven).toEqual(["claude", "codex", "claude"]);
    expect(t.reviewer.modelsGiven).toEqual(["latest", "other-model", "latest"]);
  });

  test("every review.call event holds the reviewer's model: PASS, FAIL and no-verdict", async () => {
    const t = await setup();
    t.reviewer.model = "fake-model-1";
    await t.review();
    t.reviewer.respond = () => err({ kind: "timed-out", detail: "no answer", usage: null });
    await t.review();
    t.reviewer.respond = readsTheCode;
    t.repo.write("src/sum.ts", FIXED_SUM);
    await t.repo.commitAll("fix add");
    await t.review();
    const calls = t.events("review.call").map((e) => e.data);
    expect(calls.map((c) => c.outcome)).toEqual(["FAIL", "no-verdict", "PASS"]);
    for (const call of calls) expect(call.model).toBe("fake-model-1");
  });
});

/** The `## Review input` JSON object of a prompt. */
function inputOfRaw(prompt: string): unknown {
  const m = /## Review input\n\n(`{3,})\n([\s\S]*?)\n\1/.exec(prompt);
  expect(m).not.toBeNull();
  return JSON.parse(m?.[2] ?? "null");
}

function inputOf(prompt: string) {
  return z
    .looseObject({ prior_findings: z.array(z.looseObject({ id: z.string() })) })
    .parse(inputOfRaw(prompt));
}

const CRITERIA_CARD = `${CARD_GOAL}\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: add sums\nC2 | kind: pre-merge | assert: add is exported\n`;

describe("finding ids across reviews", () => {
  test("ids F1, F2 persist through three reviews and show in the text and JSON output", async () => {
    const t = await setup(CRITERIA_CARD);
    const answers = [
      [{ ...DEFECT, ...EXTRA, severity: "blocker", criterion_ref: "C1" }],
      [
        { ...DEFECT, ...EXTRA, prior_ref: "F1", severity: "blocker" },
        { ...DEFECT, ...EXTRA, severity: "blocker", line: 3, criterion_ref: "C1" },
      ],
      [
        { ...DEFECT, ...EXTRA, prior_ref: "F1", severity: "blocker" },
        { ...DEFECT, ...EXTRA, prior_ref: "F2", severity: "blocker", line: 3 },
      ],
    ];
    let n = 0;
    t.reviewer.respond = () => ok(reply({ verdict: "FAIL", findings: answers[n++] }));
    const first = await t.review();
    expect(json(first.out)).toMatchObject({ findings: [{ id: "F1" }] });
    const second = await t.review();
    expect(json(second.out)).toMatchObject({ round: 2, findings: [{ id: "F1" }, { id: "F2" }] });
    await t.prepare();
    const text = await t.cli(["review", "--card", "A-1", "--project", "p1", "--repo", t.repo.dir]);
    expect(text.code).toBe(EXIT_FAIL);
    expect(text.out).toContain("F1 blocker src/sum.ts:2");
    expect(text.out).toContain("F2 blocker src/sum.ts:3");
    expect(text.out).toContain("    fix: return a + b");
    const stored = t.withStore((s) => s.reviewVerdictsForCard("A-1"));
    expect(stored.map((r) => JSON.parse(r.findings).map((f: { id: string }) => f.id))).toEqual([
      ["F1"],
      ["F1", "F2"],
      ["F1", "F2"],
    ]);
    const prompts = t.reviewer.prompts.map(inputOf);
    expect(prompts[1]?.prior_findings).toMatchObject([{ id: "F1", status: "open" }]);
    expect(prompts[2]?.prior_findings).toMatchObject([
      { id: "F1", status: "open", rounds: [1, 2] },
      { id: "F2", status: "open" },
    ]);
  });

  test("checking_fixes is true after a FAIL and false after a FAIL followed by a PASS", async () => {
    const t = await setup(CRITERIA_CARD);
    const flag = (i: number) =>
      z.looseObject({ checking_fixes: z.boolean() }).parse(inputOfRaw(t.reviewer.prompts[i] ?? ""))
        .checking_fixes;
    t.reviewer.respond = () =>
      ok(reply({ verdict: "FAIL", findings: [{ ...DEFECT, ...EXTRA, criterion_ref: "C1" }] }));
    await t.review();
    t.reviewer.respond = () => ok(reply({ verdict: "PASS", findings: [] }));
    await t.review();
    await t.review();
    expect([flag(0), flag(1), flag(2)]).toEqual([false, true, false]);
  });

  test("two findings citing the same earlier finding store a verdict; the second gets a new id", async () => {
    const t = await setup(CRITERIA_CARD);
    const cited = { ...DEFECT, ...EXTRA, criterion_ref: "C1" };
    t.reviewer.respond = () => ok(reply({ verdict: "FAIL", findings: [cited] }));
    const first = await t.review();
    expect(first.code).toBe(EXIT_FAIL);
    expect(json(first.out)).toMatchObject({ outcome: "verdict", verdict: "FAIL" });
    t.reviewer.respond = () =>
      ok(
        reply({
          verdict: "FAIL",
          findings: [
            { ...cited, prior_ref: "F1" },
            { ...cited, prior_ref: "F1", line: 3 },
          ],
        }),
      );
    const res = await t.review();
    expect(res.code).toBe(EXIT_FAIL);
    expect(json(res.out)).toMatchObject({ outcome: "verdict", round: 2, verdict: "FAIL" });
    expect(t.withStore((s) => s.reviewBudget("A-1"))).toMatchObject({
      rounds_used: 2,
      no_verdict_attempts: 0,
    });
    const stored = t.withStore((s) => s.reviewVerdictsForCard("A-1"));
    expect(stored).toHaveLength(2);
    const second = z
      .array(z.object({ id: z.string(), prior_ref: z.string().nullable() }))
      .parse(JSON.parse(stored[1]?.findings ?? "[]"));
    expect(second.map((x) => [x.id, x.prior_ref])).toEqual([
      ["F1", "F1"],
      ["F2", "F1"],
    ]);
    expect(t.events("review.ref-dropped")).toEqual([]);
  });
});

const SETTLE_CARD = `${CARD_GOAL}

## Acceptance criteria
C1 | kind: pre-merge | assert: add sums

## Decided
D1 | scope: {src/**,.devd/**,bump-*.txt} | topic: odd inputs | reason: handled by the caller
`;

const SETTLE_DECIDED = {
  ...DEFECT,
  file: "src/x/a.ts",
  line: 10,
  decided_ref: "D1",
  problem: "a decided point",
};
const SETTLE_BLOCKER: Finding = {
  ...DEFECT,
  severity: "blocker",
  criterion_ref: "C1",
  problem: "a real blocker",
};

describe("findings settled in code", () => {
  const storeFor = (t: Awaited<ReturnType<typeof setup>>, key: { base: string; tree: string }) =>
    t.storeVerification({ card: "A-1", ...key }, { class: "fix_check", reason: null });
  const answer = (verdict: "PASS" | "FAIL" | undefined, findings: object[]) =>
    ok(reply(verdict === undefined ? { findings } : { verdict, findings }));

  test("a decided finding is held, and a FAIL with nothing blocking computes PASS", async () => {
    const t = await setup(SETTLE_CARD);
    t.reviewer.respond = () => answer("FAIL", [SETTLE_DECIDED, SETTLE_BLOCKER]);
    await t.prepare();
    const text = await t.cli(["review", "--card", "A-1", "--project", "p1", "--repo", t.repo.dir]);
    expect(text.code).toBe(EXIT_FAIL);
    expect(text.out).toContain("F2 blocker");
    expect(text.out).not.toContain("a decided point");
    expect(text.out).toContain("  held, not blocking: F1 decided");
    const stored = t.withStore((s) => s.reviewVerdictsForCard("A-1"));
    expect(stored[0]?.verdict).toBe("FAIL");
    expect(JSON.parse(stored[0]?.findings ?? "[]")).toMatchObject([
      { id: "F1", disposition: "decided", decided_ref: "D1" },
      { id: "F2", disposition: "blocking" },
    ]);
    expect(t.events("review.finding-decided")).toHaveLength(1);

    const parked = { ...DEFECT, criterion_ref: null, problem: "unlisted", line: 3 };
    t.reviewer.respond = () => answer("FAIL", [{ ...SETTLE_DECIDED, prior_ref: "F1" }, parked]);
    const second = await t.review();
    const key = await t.currentKey();
    expect(second.code).toBe(EXIT_OK);
    expect(json(second.out)).toMatchObject({ verdict: "PASS", findings: [] });
    expect(t.withStore((s) => s.reviewPassed("A-1", key.base, key.tree))).toBe(true);
    expect(t.events("review.verdict-differs").map((e) => e.data)).toMatchObject([
      { model: "FAIL", computed: "PASS" },
    ]);
  });

  test("a re-raise that cites more places still blocks and is not held", async () => {
    const t = await setup(SETTLE_CARD);
    t.reviewer.respond = () => answer("FAIL", [SETTLE_BLOCKER]);
    await t.review();
    const wide = {
      ...SETTLE_BLOCKER,
      prior_ref: "F1",
      problem: "a wider claim",
      also: [
        { file: "src/sum.ts", line: 30 },
        { file: "src/other.ts", line: 4 },
      ],
    };
    t.reviewer.respond = () => answer("FAIL", [wide]);
    const second = await t.review();
    expect(json(second.out)).toMatchObject({
      verdict: "FAIL",
      findings: [{ id: "F1", disposition: "blocking" }],
      held: [],
    });
  });

  test("a later review counts the lead's waiver: F1 is waived, the new finding blocks, the prompt shows the reason", async () => {
    const t = await setup(SETTLE_CARD);
    t.reviewer.respond = () => answer("FAIL", [SETTLE_BLOCKER]);
    await t.review();
    const reason = "the lead ruled on F1";
    expect((await t.cli(["review", "waive", "A-1", "F1", "--reason", reason])).code).toBe(EXIT_OK);
    // The previous review omits F1; a waived id is still shown as waived.
    t.reviewer.respond = () => answer("PASS", []);
    t.repo.write("src/sum.ts", `${FIXED_SUM}// changed\n`);
    await t.repo.commitAll("change the code");
    await t.raiseCap();
    await t.review();
    t.repo.write("src/sum.ts", `${FIXED_SUM}// changed again\n`);
    await t.repo.commitAll("change the code again");
    storeFor(t, await t.currentKey());
    // Line 4 is the line the last change added.
    // A fix caused it, so the scope freeze of review 3 does not park it.
    const fresh = {
      ...DEFECT,
      line: 4,
      problem: "a new problem",
      criterion_ref: "C1",
      caused_by_fix: true,
    };
    t.reviewer.respond = () => answer("FAIL", [{ ...SETTLE_BLOCKER, prior_ref: "F1" }, fresh]);
    const res = await t.cli(["review", "--card", "A-1", "--project", "p1", "--repo", t.repo.dir]);
    expect(res.code).toBe(EXIT_FAIL);
    expect(res.out).toContain("F2 major");
    expect(res.out).not.toContain("F1 blocker");
    expect(res.out).toContain("  held, not blocking: F1 waived");
    const stored = t.withStore((s) => s.reviewVerdictsForCard("A-1")).at(-1);
    expect(stored?.verdict).toBe("FAIL");
    expect(JSON.parse(stored?.findings ?? "[]")).toMatchObject([
      { id: "F1", disposition: "waived" },
      { id: "F2", disposition: "blocking" },
    ]);
    const last = t.reviewer.prompts.at(-1) ?? "";
    expect(inputOf(last).prior_findings).toMatchObject([
      { id: "F1", status: "waived", waiver: { reason, by: "owner" } },
    ]);
    const second = t.reviewer.prompts[1] ?? "";
    expect(inputOf(second).prior_findings).toMatchObject([
      { id: "F1", status: "waived", waiver: { reason } },
    ]);
  });

  test("the verdict is computed: no verdict key, a wrong PASS and a wrong FAIL", async () => {
    const t = await setup(SETTLE_CARD);
    const attempts = () => t.withStore((s) => s.reviewBudget("A-1")).no_verdict_attempts;
    const stored = () => t.withStore((s) => s.reviewVerdictsForCard("A-1")).at(-1)?.verdict;
    t.reviewer.respond = () => answer(undefined, [SETTLE_BLOCKER]);
    expect((await t.review()).code).toBe(EXIT_FAIL);
    expect(stored()).toBe("FAIL");
    t.reviewer.respond = () => answer("PASS", [{ ...SETTLE_BLOCKER, prior_ref: "F1" }]);
    expect((await t.review()).code).toBe(EXIT_FAIL);
    expect(stored()).toBe("FAIL");
    expect(t.events("review.verdict-differs")).toHaveLength(1);
    const minor: Finding = { ...SETTLE_BLOCKER, severity: "minor" };
    t.reviewer.respond = () => answer("FAIL", [minor]);
    expect((await t.review()).code).toBe(EXIT_OK);
    expect(stored()).toBe("PASS");
    expect(t.events("review.verdict-differs")).toHaveLength(2);
    expect(attempts()).toBe(0);
  });

  test("a claim about a changed file with a quoted git path is honoured", async () => {
    const t = await setup(SETTLE_CARD);
    const odd = [
      "src/caf\u00e9.ts",
      "src/a\tb.ts",
      "src/a\x07b.ts",
      "src/a\x08b.ts",
      "src/a\x0bb.ts",
      "src/a\x0cb.ts",
      'src/q"r.ts',
    ];
    for (const name of odd) {
      t.repo.write(name, "export const x = 1;\n");
    }
    await t.repo.commitAll("add odd names");
    const edits: Finding[] = odd.map((file) => ({
      ...DEFECT,
      file,
      criterion_ref: null,
      unrequested_edit: true,
    }));
    t.reviewer.respond = () => answer("FAIL", edits);
    const res = await t.review();
    const { findings } = z
      .looseObject({ findings: z.array(z.looseObject({ file: z.string() })) })
      .parse(json(res.out));
    expect(findings.map((f) => f.file)).toEqual(odd);
    expect(t.events("review.claim-ignored")).toHaveLength(0);
  });
});

describe.concurrent("devd review: a tool's own quota text", () => {
  const CODEX_TEXT = "You've hit your usage limit. Try again at Dec 12th, 2026 11:26 AM.";
  const CLAUDE_TEXT = "You've hit your limit ∙ resets 3pm (UTC)";

  for (const text of [CODEX_TEXT, CLAUDE_TEXT]) {
    test(`the code gate returns rate-limited for "${text.slice(0, 24)}" in stderr`, async () => {
      const quota = new FakeReviewer(() =>
        err({
          kind: "process-failed",
          detail: "process failed: exit 1",
          usage: null,
          stderr: text,
        }),
      );
      const t = await setup(CARD_GOAL, quota.factory());
      const key = await t.currentKey();
      t.storeVerification(key, { class: "fix_check", reason: null });
      const before = t.withStore((s) => s.reviewBudget("A-1"));
      const res = await t.reviewCli();
      expect(res.code).toBe(EXIT_REVIEW_RATE_LIMITED);
      expect(json(res.out)).toMatchObject({ outcome: "rate-limited" });
      expect(t.withStore((s) => s.reviewBudget("A-1"))).toEqual(before);
      expect(t.events("review.call")[0]?.data).toMatchObject({ outcome: "rate-limited" });
    });
  }
});
