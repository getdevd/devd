/**
 * `devd review` on a worker: the budget and the verdicts are HQ's. The fake HQ runs the
 * real `devd hq-store` against its own store; the worker's own store is seeded to
 * disagree with it, so a read from the wrong place changes the outcome.
 */

import { Database } from "bun:sqlite";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  type CliDeps,
  EXIT_FAIL,
  EXIT_OK,
  EXIT_REVIEW_CAP_REACHED,
  EXIT_REVIEW_NO_VERDICT,
  EXIT_REVIEW_NO_VERDICT_LIMIT,
} from "../../../src/cli/deps.ts";
import { afterHqAhead, type HqAhead, newHqAhead } from "../../../src/cli/hq-ahead.ts";
import { main } from "../../../src/cli/router.ts";
import { setBareIdCompat } from "../../../src/core/card-namespaces.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { err, ok } from "../../../src/core/result.ts";
import { LATEST_SCHEMA_VERSION, type NewReviewVerdict, Store } from "../../../src/core/store.ts";
import type { Finding } from "../../../src/gates/review/verdict.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { blockOf } from "../../../src/sessions/clear-blocks.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { VerifyResult } from "../../../src/verify/verify.ts";
import { budget } from "../../helpers/budget.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import {
  depsFor,
  HQ_SSH,
  HqWorld,
  homeWith,
  isCardRefresh,
  SESSION_ENV,
  withoutRefreshWarning,
  workerCall,
} from "../../helpers/hq-world.ts";
import { fileRecorder, keyLookups } from "../../helpers/key-recorder.ts";
import { turn } from "../../helpers/race.ts";
import { priorFindingsOf } from "../../helpers/review-input.ts";
import { dumpStore } from "../../helpers/store-dump.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

// The worst test makes two reviews. Each reads the key (3 git children) and, when it
// runs, the change (about 9 more). Setup is a repo with a commit (about 6).
setDefaultTimeout(budget({ git: 40 }));

// The tests run at once, and the end of one removes the plain temp dirs of all of them:
// each test's dirs are kept until the file ends.
const own = () => lastingTempDir("devd-review-hq-", () => {});

/** The card of the fixture: team `A` of the workspace `w`, which project p1 reads and HQ's config also names. */
const CARD = "w_A-1";
const SESSION = { ...SESSION_ENV, DEVD_CARD: CARD, DEVD_PROJECT: "p1" };
const CANARY = `CANARY-${crypto.randomUUID()}`;
/**
 * The HQ call that appends the review.call event. A keyless worker also queues its card move
 * on HQ as an event, so the count is of this kind only.
 */
const isReviewCall = (argv: readonly string[]): boolean =>
  argv.includes("appendEvent") && argv.some((a) => a.includes('"kind":"review.call"'));
const WORKER_CONFIG = {
  hq: HQ_SSH,
  connections: {
    one: {
      kind: "linear",
      workspace: "w",
      team: "A",
      api_key_env: "DEVD_TEST_KEY_ONE",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { p1: { repo: "/r/example-handle2/one", connection: "one" } },
};

const PASS = JSON.stringify({ verdict: "PASS", findings: [] });
const EXTRA = {
  criterion_ref: null,
  decided_ref: null,
  prior_ref: null,
  caused_by_fix: false,
  unrequested_edit: false,
  evidence: null,
  also: [],
};
const finding = (problem: string): Finding => ({
  severity: "major",
  file: "src/sum.ts",
  line: 2,
  problem,
  fix: "change it",
  ...EXTRA,
  criterion_ref: "C1",
});

const Out = z.looseObject({ outcome: z.string() });

async function setup(
  reply: (prompt: string) => string = () => PASS,
  description = "add() returns the sum of its arguments.\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: add sums\n",
) {
  const repo = await GitRepo.create(
    { "src/sum.ts": "export const add = (a: number, b: number) => 0;\n" },
    own(),
  );
  await repo.git(["checkout", "-q", "-b", "work"]);
  repo.write("src/sum.ts", "export const add = (a: number, b: number) => a + b;\n");
  await repo.commitAll("implement add");
  // The card worktree `raise-cap` reads the branch diff from.
  await repo.git([
    "worktree",
    "add",
    "-q",
    "-b",
    CARD,
    join(repo.dir, ".devd", "worktrees", CARD),
    "main",
  ]);
  const clock = new SupervisedClock(1_000);
  const world = new HqWorld(clock);
  const home = homeWith(WORKER_CONFIG);
  const dbPath = join(home, ".devd", "devd.db");
  const tracker = new FakeTracker([{ id: "todo", name: "Todo" }]);
  tracker.put("A-1", "Todo", "Make add() add", description);
  const { factory } = fakeFactory({ one: tracker });
  // A worker holds no tracker key; it reads the card text its session saved.
  {
    const opened = Store.open(dbPath, clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    opened.value.saveCardText({
      card_id: CardId.parse(CARD),
      connection: "one",
      title: "Make add() add",
      description,
      saved_at: 1,
    });
    opened.value.close();
  }
  const reviewer = new FakeReviewer((prompt) => ok({ message: reply(prompt), usage: null }));
  /** The state box of the worker process; none by default, as in a process from before it. */
  let box: HqAhead | undefined;

  async function cli(
    argv: readonly string[],
    role: Record<string, string> = {},
    wrap = (env: Record<string, string>) => env,
  ) {
    let out = "";
    let errText = "";
    const deps: CliDeps = {
      clock,
      env: wrap({ HOME: home, DEVD_TEST_KEY_ONE: "sentinel-value-one", ...SESSION, ...role }),
      cwd: repo.dir,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        errText += t;
      },
      which: () => null,
      tracker: factory,
      reviewer: reviewer.factory(),
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("these tests never start a session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("these tests never ship");
      },
      readStdin: async () => "",
      transport: world,
      ...(box === undefined ? {} : { hqAhead: box }),
    };
    const code = await main(argv, deps);
    return { code, out, err: withoutRefreshWarning(errText) };
  }

  /** A `devd review` on the worker. */
  let reviewCalls = 0;
  const review = async (
    wrap?: (env: Record<string, string>) => Record<string, string>,
    asked = CARD,
  ) => {
    // A call on the tree of an earlier FAIL round is refused, so each later call commits a change.
    if (reviewCalls++ > 0) {
      repo.write(`bump-${reviewCalls}.txt`, `${reviewCalls}\n`);
      await repo.commitAll(`change ${reviewCalls}`);
    }
    const key = await currentKey();
    seedWorker((s) => {
      if (s.getVerification(CardId.parse(CARD), key.base, key.tree) === null) verified(s, key);
    });
    return cli(
      ["review", "--card", asked, "--project", "p1", "--repo", repo.dir, "--json"],
      {},
      wrap,
    );
  };
  async function currentKey() {
    const remote = await repo.git([
      "for-each-ref",
      "--format=%(refname)",
      "refs/remotes/origin/main",
    ]);
    const base = await repo.git(["merge-base", remote === "" ? "main" : "origin/main", "HEAD"]);
    return { base, tree: await repo.git(["rev-parse", "HEAD^{tree}"]) };
  }
  function verified(s: Store, key: { base: string; tree: string }) {
    const result = VerifyResult.parse({
      card_id: CARD,
      base_commit: key.base,
      head_commit: key.base,
      tree_id: key.tree,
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
    s.putVerification(
      {
        card_id: CardId.parse(CARD),
        base_commit: key.base,
        tree_id: key.tree,
        passed: true,
        verified_at: 500,
        result,
      },
      "static",
    );
  }
  /** Writes the worker's own store directly: no HQ-owned guard, as before the upgrade. */
  function seedWorker<T>(fn: (s: Store) => T): T {
    const opened = Store.open(dbPath, clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    try {
      return fn(opened.value);
    } finally {
      opened.value.close();
    }
  }
  const failed = (round: number, base: string, problem = "x", id?: string): NewReviewVerdict => ({
    card_id: CARD,
    base_commit: base,
    head_tree: `old-tree-${round}`,
    round,
    verdict: "FAIL",
    findings: JSON.stringify([{ ...finding(problem), ...(id === undefined ? {} : { id }) }]),
  });
  /** Three used fix rounds on HQ, at the current base. */
  async function hqUsedNine(id?: string) {
    const { base } = await currentKey();
    world.store((s) => {
      for (let round = 1; round <= 9; round++) s.recordReviewVerdict(failed(round, base, "x", id));
    });
  }
  /** A `devd review waive` run on the worker by a TL: it goes to HQ. */
  const waiveOnWorker = (finding: string) => {
    // The TL form needs a disputed reply, and a check that finds no `zzz` in its output.
    world.store((s) =>
      s.recordFindingReply({
        card: CARD,
        finding,
        kind: "disputed",
        ref: null,
        reason: "no",
        expected_row: s.latestReviewVerdictForCard(CARD)?.id ?? 0,
      }),
    );
    const proof = ["--evidence", "src/sum.ts:1 zzz", "--check", "echo ok"];
    return cli(["review", "waive", CARD, finding, "--reason", "ruled on", ...proof], {
      DEVD_ROLE: "tl",
    });
  };
  const raiseOnHq = async () => {
    let out = "";
    let errText = "";
    // HQ reads the branch from the card worktree under the repo.
    const deps = {
      ...depsFor(
        { home: world.home, clock, env: {} },
        (t) => {
          out += t;
        },
        (t) => {
          errText += t;
        },
      ),
      cwd: repo.dir,
    };
    const code = await main(["review", "raise-cap", CARD], deps);
    return { code, out, err: withoutRefreshWarning(errText) };
  };
  /** A `devd review raise-cap` run on the worker: it goes to HQ. */
  const raiseOnWorker = () => cli(["review", "raise-cap", CARD]);
  /** A rebased card on HQ with ten rebase-review rounds used. */
  async function hqUsedTenRebaseRounds() {
    const { base } = await currentKey();
    world.store((s) => {
      s.markRebased(CARD);
      for (let round = 1; round <= 10; round++) {
        s.recordReviewVerdict({ ...failed(round, base), rebase_review: true });
      }
    });
  }
  /** Every row the worker's file holds in `table`, read apart from any Store. */
  function dump(table: "review_verdicts" | "review_budgets") {
    const db = new Database(dbPath, { readonly: true });
    try {
      return db.query(`SELECT * FROM ${table} ORDER BY 1`).all();
    } finally {
      db.close();
    }
  }
  /** The event kinds the worker's own file holds. */
  const localEvents = (kind: string) => {
    const db = new Database(dbPath, { readonly: true });
    try {
      return db.query("SELECT data FROM events WHERE kind = ?").all(kind);
    } finally {
      db.close();
    }
  };
  const hqEvents = (kind: string) => world.store((s) => s.eventsOfKind(kind));
  /** A `devd review` with no `devd verify` result stored for the change. */
  const reviewUnverified = () =>
    cli(["review", "--card", CARD, "--project", "p1", "--repo", repo.dir, "--json"]);
  const localRows = (table: "review_verdicts" | "review_budgets") => dump(table).length;
  // The worker's file exists before the first command, as on a machine that ran devd before.
  seedWorker(() => undefined);
  /** The worker's ledger, loaded here so a base without it fails by assertion. */
  const ledger = async () => {
    const mod = await import("../../../src/cli/hq-review-ledger.ts").catch(() => null);
    expect(mod?.hqReviewLedger).toBeDefined();
    if (mod === null) throw new Error("no HQ review ledger");
    return mod.hqReviewLedger(workerCall(world), clock);
  };
  return {
    useBox: (b: HqAhead) => {
      box = b;
    },
    repo,
    home,
    world,
    reviewer,
    review,
    raiseOnHq,
    raiseOnWorker,
    waiveOnWorker,
    cli,
    hqUsedTenRebaseRounds,
    hqUsedNine,
    seedWorker,
    failed,
    localRows,
    localEvents,
    hqEvents,
    reviewUnverified,
    dump,
    ledger,
    currentKey,
  };
}

const json = (out: string) => Out.parse(JSON.parse(out));

/** True for the call that records a gate command's own result. */
const isCommandRecord = (argv: readonly string[]) =>
  argv.some((a) => a.includes('"kind":"command.'));

describe("the cap is HQ's", () => {
  test("fixture (a): an empty worker store, HQ with 9 used rounds: refused, the reviewer is not called", async () => {
    const t = await setup();
    await t.hqUsedNine();
    const res = await t.review();
    expect(res.code).toBe(EXIT_REVIEW_CAP_REACHED);
    expect(json(res.out)).toMatchObject({ outcome: "refused", reason: "cap-reached" });
    expect(t.reviewer.prompts).toHaveLength(0);
  });

  test("the cap refusal counts the surviving findings, and the report reads HQ's rows through the worker", async () => {
    const t = await setup();
    await t.hqUsedNine();
    const res = await t.review();
    expect(res.code).toBe(EXIT_REVIEW_CAP_REACHED);
    expect(JSON.parse(res.out)).toMatchObject({
      reason: "cap-reached",
      surviving: 1,
      report: `run devd review report --card ${CARD}`,
    });
    const text = await t.cli(["review", "--card", CARD, "--project", "p1", "--repo", t.repo.dir]);
    expect(text.out).toContain("surviving: 1");
    expect(text.out).toContain(`run devd review report --card ${CARD}`);
    const report = await t.cli(["review", "report", "--card", CARD, "--project", "p1"]);
    expect(report.code).toBe(EXIT_OK);
    expect(report.out.split("\n")[0]).toBe(
      `${CARD}: 9 reviews, fix-round cap 9, 1 surviving blocking finding(s)`,
    );
    expect(report.out).toContain("1. FL9x1 major src/sum.ts:2 x");
    t.world.store((s) =>
      s.recordFindingReply({
        card: CARD,
        finding: "FL9x1",
        kind: "disputed",
        ref: null,
        reason: "the helper is also used by X",
        expected_row: 9,
      }),
    );
    const disputed = await t.cli(["review", "report", "--card", CARD, "--project", "p1"]);
    expect(disputed.out).toContain("reply disputed: the helper is also used by X");
    expect(t.localRows("review_verdicts")).toBe(0);
  });

  test("a review on the worker reads no tracker key from env or the poll env file", async () => {
    const t = await setup();
    const pollEnv = join(t.home, ".devd", "poll.env");
    writeFileSync(pollEnv, `DEVD_TEST_KEY_ONE=${CANARY}\n`);
    const env = keyLookups("DEVD_TEST_KEY_ONE");
    const files = fileRecorder([pollEnv]);
    try {
      const res = await t.review(env.wrap);
      expect(res.code).toBe(EXIT_OK);
      expect(json(res.out)).toMatchObject({ outcome: "verdict" });
      expect(files.seen()).toEqual([]);
    } finally {
      files.restore();
    }
    expect(t.reviewer.prompts).toHaveLength(1);
    expect(env.lookups()).toBe(0);
    expect(JSON.stringify(t.world.calls)).not.toContain(CANARY);
  });

  test("fixture (a) after HQ raises the cap: the review runs, the verdict is on HQ and not on the worker", async () => {
    const t = await setup();
    await t.hqUsedNine();
    expect((await t.raiseOnHq()).code).toBe(0);
    const res = await t.review();
    expect(res.code).toBe(EXIT_OK);
    expect(json(res.out)).toMatchObject({ outcome: "verdict", budget: "normal", round: 10 });
    expect(t.reviewer.prompts).toHaveLength(1);
    const latest = t.world.store((s) => s.latestReviewVerdictForCard(CARD));
    expect(latest).toMatchObject({ verdict: "PASS", round: 10 });
    expect(t.world.store((s) => s.reviewBudget(CARD).rounds_used)).toBe(10);
    expect(t.localRows("review_verdicts")).toBe(0);
    expect(t.localRows("review_budgets")).toBe(0);
  });

  test("fixture (b): a stale exhausted budget on the worker does not decide: refused before the raise, runs after it", async () => {
    const t = await setup();
    await t.hqUsedNine();
    const { base } = await t.currentKey();
    t.seedWorker((s) => {
      for (let round = 1; round <= 9; round++)
        s.recordReviewVerdict(t.failed(round, base, "local"));
      s.recordNoVerdictAttempt(CARD);
    });
    const seeded = { verdicts: t.dump("review_verdicts"), budgets: t.dump("review_budgets") };
    expect(seeded.verdicts).toHaveLength(9);
    expect(seeded.budgets).toHaveLength(1);
    const before = await t.review();
    expect(before.code).toBe(EXIT_REVIEW_CAP_REACHED);
    expect(t.reviewer.prompts).toHaveLength(0);
    expect((await t.raiseOnHq()).code).toBe(0);
    const after = await t.review();
    expect(after.code).toBe(EXIT_OK);
    expect(t.reviewer.prompts).toHaveLength(1);
    // The seeded worker rows are exactly as they were, and no row was added.
    expect(t.dump("review_verdicts")).toEqual(seeded.verdicts);
    expect(t.dump("review_budgets")).toEqual(seeded.budgets);
  });
});

describe("waive from a worker", () => {
  test("a card at its cap is refused a review, and the waiver passes its tree without a round", async () => {
    const t = await setup();
    await t.hqUsedNine("F1");
    const refused = await t.review();
    expect(refused.code).toBe(EXIT_REVIEW_CAP_REACHED);
    expect(json(refused.out)).toMatchObject({ outcome: "refused", reason: "cap-reached" });
    const last = t.world.store((s) => s.latestReviewVerdictForCard(CARD));
    const id = JSON.parse(last?.findings ?? "[]")[0]?.id ?? `FL${last?.id}x1`;
    const waived = await t.waiveOnWorker(id);
    expect(waived.code).toBe(0);
    t.world.store((s) => {
      // A TL waiver counts only once the re-check keeps it.
      expect(s.reviewPassed(CARD, last?.base_commit ?? "", last?.head_tree ?? "")).toBe(false);
      expect(s.recheckWaiver(CARD, id, true).kind).toBe("rechecked");
      expect(s.reviewPassed(CARD, last?.base_commit ?? "", last?.head_tree ?? "")).toBe(true);
      expect(s.reviewBudget(CARD).rounds_used).toBe(9);
    });
    const again = await t.review();
    expect(again.code).toBe(EXIT_REVIEW_CAP_REACHED);
    expect(t.reviewer.prompts).toHaveLength(0);
  });
});

describe("raise-cap from a worker", () => {
  test("goes to HQ, raises the rebase cap, and the worker's next review enforces it", async () => {
    const t = await setup();
    await t.hqUsedTenRebaseRounds();
    const refused = await t.review();
    expect(refused.code).toBe(EXIT_REVIEW_CAP_REACHED);
    expect(json(refused.out)).toMatchObject({ reason: "rebase-cap-reached" });
    const raised = await t.raiseOnWorker();
    expect(raised.code).toBe(0);
    expect(raised.out).toBe(
      `raised the rebase-review cap for ${CARD} to 13 rebase-review rounds\n`,
    );
    expect(t.world.store((s) => s.reviewBudget(CARD))).toMatchObject({ rebase_cap_extra: 3 });
    expect(t.world.store((s) => s.eventsOfKind("review.cap-raised")).map((e) => e.data)).toEqual([
      { card: CARD, cap: 13, budget: "rebase" },
    ]);
    expect(t.localEvents("review.cap-raised")).toEqual([]);
    const res = await t.review();
    expect(res.code).toBe(EXIT_OK);
    expect(json(res.out)).toMatchObject({
      outcome: "verdict",
      budget: "rebase",
      round: 11,
      cap: 13,
    });
  });
});

describe("the other reads are HQ's", () => {
  test("the findings of the previous FAIL are HQ's, not the worker's own", async () => {
    const t = await setup();
    const { base } = await t.currentKey();
    t.world.store((s) => s.recordReviewVerdict(t.failed(1, base, "HQ-PROBLEM-TEXT")));
    t.seedWorker((s) => s.recordReviewVerdict(t.failed(1, base, "LOCAL-PROBLEM-TEXT")));
    const res = await t.review();
    expect(res.code).toBe(EXIT_OK);
    const prompt = t.reviewer.prompts[0] ?? "";
    expect(prompt).toContain("HQ-PROBLEM-TEXT");
    expect(prompt).not.toContain("LOCAL-PROBLEM-TEXT");
  });

  test("a verdict at another base on HQ, with rebased_at unset on both, uses the rebase budget", async () => {
    const t = await setup();
    t.world.store((s) => s.recordReviewVerdict(t.failed(1, "an-older-base")));
    const res = await t.review();
    expect(json(res.out)).toMatchObject({ outcome: "verdict", budget: "rebase" });
    expect(t.world.store((s) => s.reviewBudget(CARD).rebase_rounds_used)).toBe(1);
    expect(t.localRows("review_verdicts")).toBe(0);
  });

  test("a rebase marked by a worker is on HQ, and the next review uses the rebase budget", async () => {
    const t = await setup();
    await (await t.ledger()).markRebased(CARD);
    expect(t.world.store((s) => s.reviewBudget(CARD).rebased_at)).not.toBeNull();
    expect(t.localRows("review_budgets")).toBe(0);
    const res = await t.review();
    expect(json(res.out)).toMatchObject({ outcome: "verdict", budget: "rebase" });
  });

  test("three no-verdict attempts counted on HQ make the next review refuse, from HQ's count", async () => {
    const t = await setup();
    const ledger = await t.ledger();
    for (let i = 0; i < 3; i++) await ledger.recordNoVerdictAttempt(CARD);
    expect(t.localRows("review_budgets")).toBe(0);
    const res = await t.review();
    expect(res.code).toBe(EXIT_REVIEW_NO_VERDICT_LIMIT);
    expect(json(res.out)).toMatchObject({ outcome: "refused", reason: "no-verdict-limit" });
    expect(t.reviewer.prompts).toHaveLength(0);
  });
});

describe("failures of the path to HQ", () => {
  test("HQ unreachable at the first read: HQ down, retry, the reviewer is not called, HQ is unchanged", async () => {
    const t = await setup();
    t.world.failIf = () => ({ kind: "unreachable", detail: "no route" });
    const res = await t.review();
    expect(res.code).toBe(EXIT_FAIL);
    expect(res.err).toContain("HQ down, retry");
    expect(t.reviewer.prompts).toHaveLength(0);
    // A read is retried: the first try and three more.
    expect(
      t.world.calls.filter((c) => !isCommandRecord(c.argv) && !isCardRefresh(c.argv)),
    ).toHaveLength(4);
    expect(t.world.store((s) => s.reviewBudget(CARD))).toMatchObject({
      rounds_used: 0,
      no_verdict_attempts: 0,
    });
  });

  test("a lost reply to the verdict write: written once, one row on HQ, may have run, no second write", async () => {
    const t = await setup();
    t.world.loseReplyIf = (call) =>
      call.argv.includes("recordReviewVerdict")
        ? { kind: "unreachable", detail: "connection lost" }
        : null;
    const res = await t.review();
    expect(res.code).not.toBe(EXIT_OK);
    expect(res.err).toContain("may have run");
    expect(t.world.calls.filter((c) => c.argv.includes("recordReviewVerdict"))).toHaveLength(1);
    expect(t.world.store((s) => s.reviewBudget(CARD).rounds_used)).toBe(1);
  });

  test("reviewBudget failing after a recorded attempt: the attempt stays once, the HQ error is reported, not a made-up count", async () => {
    const t = await setup(() => "this is not a verdict");
    t.world.failIf = (call) =>
      call.argv.includes("reviewBudget") &&
      t.world.calls.some((c) => c.argv.includes("recordNoVerdictAttempt"))
        ? { kind: "unreachable", detail: "no route" }
        : null;
    const res = await t.review();
    expect(res.code).toBe(EXIT_FAIL);
    expect(res.code).not.toBe(EXIT_REVIEW_NO_VERDICT);
    expect(res.err).toContain("HQ down, retry");
    expect(res.out).not.toContain("no-verdict");
    expect(t.reviewer.prompts).toHaveLength(1);
    expect(t.world.store((s) => s.reviewBudget(CARD).no_verdict_attempts)).toBe(1);
  });
});

describe("the review events are HQ's", () => {
  const seen = (t: Awaited<ReturnType<typeof setup>>, kind: string) => {
    expect(t.hqEvents(kind)).toHaveLength(1);
    expect(t.localEvents(kind)).toHaveLength(0);
    return t.hqEvents(kind)[0]?.data;
  };

  test("a FAIL verdict leaves one review.call on HQ and none on the worker", async () => {
    const t = await setup(() => JSON.stringify({ verdict: "FAIL", findings: [finding("bad")] }));
    const res = await t.review();
    expect(res.code).toBe(EXIT_FAIL);
    expect(seen(t, "review.call")).toMatchObject({ card: CARD, outcome: "FAIL" });
  });

  test("a PASS verdict is a review.call on HQ", async () => {
    const t = await setup();
    await t.review();
    expect(seen(t, "review.call")).toMatchObject({ card: CARD, outcome: "PASS" });
  });

  test("a call with no verdict is a review.call on HQ", async () => {
    const t = await setup(() => "not a verdict");
    await t.review();
    expect(seen(t, "review.call")).toMatchObject({ card: CARD, outcome: "no-verdict" });
  });

  test("a rate-limited call is a review.call on HQ", async () => {
    const t = await setup();
    t.reviewer.respond = () =>
      err({ kind: "process-failed", detail: "429 Too Many Requests", usage: null });
    await t.review();
    expect(seen(t, "review.call")).toMatchObject({ card: CARD, outcome: "rate-limited" });
  });

  test("the cap refusal is on HQ, and blockOf on HQ reads it for the block", async () => {
    const t = await setup();
    await t.hqUsedNine();
    await t.review();
    expect(seen(t, "review.refused")).toMatchObject({ card: CARD, reason: "cap-reached" });
    t.world.store((s) =>
      s.appendEvent("card.blocked", {
        card: CARD,
        session: SESSION_ENV.DEVD_SESSION_ID,
        reason: "q",
      }),
    );
    const found = t.world.store((s) => blockOf(s, CARD, SESSION_ENV.DEVD_SESSION_ID));
    expect(found?.operation).toMatchObject({
      kind: "review.refused",
      data: { reason: "cap-reached" },
    });
  });

  test("with the refusal left on the worker, blockOf on HQ finds no cap block", async () => {
    const t = await setup();
    t.seedWorker((s) => s.appendEvent("review.refused", { card: CARD, reason: "cap-reached" }));
    t.world.store((s) =>
      s.appendEvent("card.blocked", {
        card: CARD,
        session: SESSION_ENV.DEVD_SESSION_ID,
        reason: "q",
      }),
    );
    expect(t.world.store((s) => blockOf(s, CARD, SESSION_ENV.DEVD_SESSION_ID))).toBeNull();
  });

  test("a refusal for no verify result is on HQ", async () => {
    const t = await setup();
    await t.reviewUnverified();
    expect(seen(t, "review.refused")).toMatchObject({ card: CARD, reason: "no-verify-pass" });
  });

  test("a slow HQ: the command returns after the event is stored", async () => {
    const t = await setup();
    const exec = t.world.exec.bind(t.world);
    t.world.exec = async (m, argv, opts) => {
      if (argv.includes("appendEvent")) await turn();
      await turn();
      return exec(m, argv, opts);
    };
    const res = await t.review();
    expect(res.code).toBe(EXIT_OK);
    expect(t.hqEvents("review.call")).toHaveLength(1);
  });

  test("a slow rejection warns and keeps the exit code", async () => {
    const t = await setup();
    const exec = t.world.exec.bind(t.world);
    let sent = 0;
    t.world.exec = async (m, argv, opts) => {
      if (!isReviewCall(argv)) return exec(m, argv, opts);
      sent++;
      await turn();
      await turn();
      return err({ kind: "unreachable", detail: "no route" });
    };
    const res = await t.review();
    expect(res.code).toBe(EXIT_OK);
    expect(res.err).toContain("could not record review.call on HQ");
    expect(t.localEvents("review.call")).toHaveLength(0);
    expect(t.hqEvents("review.call")).toHaveLength(0);
    expect(sent).toBe(1);
  });

  test("a lost reply: one call, one event on HQ", async () => {
    const t = await setup();
    t.world.loseReplyIf = (call) =>
      isReviewCall(call.argv) ? { kind: "unreachable", detail: "connection lost" } : null;
    const res = await t.review();
    expect(res.code).toBe(EXIT_OK);
    expect(res.err).toContain("could not record review.call on HQ");
    expect(t.world.calls.filter((c) => isReviewCall(c.argv))).toHaveLength(1);
    expect(t.hqEvents("review.call")).toHaveLength(1);
  });
});

describe("the lineage on the worker path", () => {
  test("the worker's prompt shows prior findings only HQ holds, and the new row lands on HQ", async () => {
    const t = await setup(() => JSON.stringify({ verdict: "FAIL", findings: [finding("again")] }));
    const { base } = await t.currentKey();
    t.world.store((s) => s.recordReviewVerdict(t.failed(1, base, "only-on-hq")));
    const res = await t.review();
    expect(json(res.out)).toMatchObject({ outcome: "verdict", findings: [{ id: "F1" }] });
    const prompt = t.reviewer.prompts[0] ?? "";
    expect(prompt).toContain('"round": 2');
    expect(prompt).toContain("only-on-hq");
    expect(t.world.store((s) => s.reviewVerdictsForCard(CARD))).toHaveLength(2);
    expect(t.localRows("review_verdicts")).toBe(0);
  });
});

describe("the settle events on the worker path", () => {
  const card = `Make add() add.

## Acceptance criteria
C1 | kind: pre-merge | assert: add sums

## Decided
D1 | scope: {src/**,.devd/**,bump-*.txt} | topic: odd inputs | reason: the caller handles them
`;
  const decided = { ...finding("a decided point"), file: "src/x/a.ts", decided_ref: "D1" };
  const blocker = { ...finding("a real blocker"), severity: "blocker", criterion_ref: "C1" };

  test("the decided and verdict-differs events are on HQ and not on the worker", async () => {
    let n = 0;
    const answers = [[decided, blocker], [decided]];
    const t = await setup(() => JSON.stringify({ verdict: "FAIL", findings: answers[n++] }), card);
    await t.review();
    await t.review();
    expect(t.hqEvents("review.finding-decided")).toHaveLength(2);
    expect(t.hqEvents("review.verdict-differs")).toHaveLength(1);
    for (const kind of ["finding-decided", "verdict-differs"]) {
      expect(t.localEvents(`review.${kind}`)).toHaveLength(0);
    }
  });
});

describe("finding replies from a worker", () => {
  test("a disputed reply is written on HQ, and the worker's next prompt shows it", async () => {
    const t = await setup(() => JSON.stringify({ verdict: "FAIL", findings: [finding("x")] }));
    await t.review();
    const reason = "the helper is also used by X";
    const res = await t.cli([
      "review",
      "reply",
      "--card",
      CARD,
      "--finding",
      "F1",
      "--disputed",
      reason,
    ]);
    expect(res.err).toBe("");
    expect(res.code).toBe(EXIT_OK);
    const rows = t.world.store((s) => s.findingRepliesForCard(CARD));
    expect(rows.map((r) => [r.finding_id, r.kind, r.after_row])).toEqual([["F1", "disputed", 1]]);
    expect(t.dump("review_verdicts")).toHaveLength(0);
    await t.review();
    const prior = priorFindingsOf(t.reviewer.prompts[1] ?? "");
    expect(prior.find((f) => f.id === "F1")).toMatchObject({
      status: "open",
      reply: { kind: "disputed", ref: null, reason },
    });
  });
});

describe("HQ turns newer after the verdict is recorded", () => {
  test("the review keeps its PASS, its events are sent through the new binary, and it is not run again", async () => {
    const t = await setup();
    const box = newHqAhead();
    t.useBox(box);
    const refusal = `devd-remote-started\ndevd: refused: HQ speaks protocol 2 schema ${LATEST_SCHEMA_VERSION + 1}; this caller sent protocol 2 schema ${LATEST_SCHEMA_VERSION}; update devd on the older machine\n`;
    let recorded = false;
    const real = t.world.exec.bind(t.world);
    t.world.exec = async (machine, argv, opts) => {
      if (recorded) return ran(8, "", refusal);
      const res = await real(machine, argv, opts);
      if (argv.includes("recordReviewVerdict")) recorded = true;
      return res;
    };
    const res = await t.review();
    expect(recorded).toBe(true);
    expect(res.code).toBe(EXIT_OK);
    expect(json(res.out)).toMatchObject({ outcome: "verdict" });
    expect(box.ahead).not.toBeNull();
    expect(box.opRefused).toBe(false);
    const kinds = box.events.map((e) => e.kind);
    expect(kinds).toContain("review.call");
    const verdicts = t.world.store((s) => s.reviewVerdictsForCard(CARD));
    expect(verdicts).toHaveLength(1);
    const spawned: (readonly string[])[] = [];
    let reads = 0;
    const exit = await afterHqAhead(
      ["review", "--card", CARD, "--project", "p1", "--repo", t.repo.dir, "--json"],
      res.code,
      box,
      {
        clock: new FakeClock(1_000),
        env: { HOME: "/h", ...SESSION },
        cwd: t.repo.dir,
        err: () => {},
        execPath: "/x/old/devd",
        realpath: (p) =>
          p !== "/h/.local/bin/devd" ? p : ++reads > 1 ? "/x/new/devd" : "/x/old/devd",
        executable: () => true,
        spawn: async (argv) => {
          spawned.push(argv);
          return 0;
        },
      },
    );
    expect(exit).toBe(EXIT_OK);
    expect(spawned).toHaveLength(box.events.length);
    expect(spawned.every((a) => a[0] === "/x/new/devd" && a[1] === "hq-forward")).toBe(true);
    expect(t.world.store((s) => s.reviewVerdictsForCard(CARD))).toHaveLength(1);
  });
});

describe("the protocol of a worker's call", () => {
  const SCHEMA = String(LATEST_SCHEMA_VERSION);
  const hqFile = (t: Awaited<ReturnType<typeof setup>>) => join(t.world.home, ".devd", "devd.db");

  test("a call of protocol 1 is refused, and every table of HQ is as it was", async () => {
    const t = await setup();
    t.world.store(() => undefined);
    const before = dumpStore(hqFile(t));
    t.world.override = () => ({ DEVD_HQ_PROTOCOL: "1", DEVD_HQ_SCHEMA: SCHEMA });
    const res = await t.review();
    expect(res.code).not.toBe(EXIT_OK);
    expect(res.err).toContain(
      `HQ speaks protocol 2 schema ${SCHEMA}; this caller sent protocol 1 schema ${SCHEMA}`,
    );
    expect(dumpStore(hqFile(t))).toEqual(before);
  });

  test("a call of protocol 2 records its review row under the card's key", async () => {
    // The keys are on for this call: the preload's bare-id compat is off while it runs.
    setBareIdCompat(false);
    const t = await setup();
    t.world.override = () => ({ DEVD_HQ_PROTOCOL: "2", DEVD_HQ_SCHEMA: SCHEMA });
    const res = await t.review(undefined, "A-1").finally(() => setBareIdCompat(true));
    expect(json(res.out)).toMatchObject({ outcome: "verdict" });
    const rows = t.world.store((s) => s.reviewVerdictsForCard(CARD));
    expect(rows.map((r) => r.card_id)).toEqual([CARD]);
    expect(t.world.store((s) => s.reviewVerdictsForCard("A-1"))).toEqual([]);
  });
});
