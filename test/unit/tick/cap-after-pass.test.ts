import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { tickCommand } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { capOf, Store } from "../../../src/core/store.ts";
import { raiseCap, runReview } from "../../../src/gates/review/gate.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { VerifyResult } from "../../../src/verify/verify.ts";
import { cardBranch } from "../../helpers/card-worktree.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const PROSE =
  "Full gate failed on one expected value; I fixed it but the review cap is reached (round 9 PASS was on the tree without it). Need: cap raise for one review.";
const NOW = 1_800_000_000_000;
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

/** A fake tracker that records each card it is asked to read. */
class CountingTracker extends FakeTracker {
  readonly asked: string[] = [];
  constructor() {
    super(STATES);
  }
  override card(...args: Parameters<FakeTracker["card"]>) {
    this.asked.push(args[0]);
    return super.card(...args);
  }
}

type Kind = "gone" | "blocked";

/** Gone rows first, then blocked rows; every card has a session that ended. */
function world(opts: { rounds: number; before: "fail" | "refused" | "pass"; hard?: boolean }) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      machines: { hq: { slots: 4 } },
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "K",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { reads: { repo: "/r/a", connection: "c" } },
    }),
  );
  const clock = new FakeClock(NOW);
  const dbPath = join(home, ".devd", "devd.db");
  const db = <T>(body: (s: Store) => T): T => {
    const s = Store.open(dbPath, clock);
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return body(s.value);
    } finally {
      s.value.close();
    }
  };
  const tracker = new CountingTracker();
  const { factory } = fakeFactory({ c: tracker });
  const rows: Record<string, unknown>[] = [];
  const seed = (s: Store, card: string, id: string) => {
    seedSpecState(s, card, "PASS", "", `card ${card}`);
    for (let r = 1; r <= opts.rounds; r++)
      s.recordReviewVerdict({
        card_id: card,
        base_commit: "b",
        head_tree: `t${r}`,
        round: r,
        verdict: r === opts.rounds ? "PASS" : "FAIL",
        findings: "[]",
      });
    if (opts.hard) for (let i = 0; i < 10; i++) s.addReviewCap(card, "fix");
    s.appendEvent("review.call", { card, outcome: "PASS" });
    s.appendEvent("review.refused", { card, reason: "cap-reached" });
    s.appendEvent("card.blocked", { card, session: id, reason: PROSE });
  };
  const add = (card: string, n: number, attention: Kind) => {
    const id = `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    db((s) => {
      s.insertSession({
        session_id: id,
        name: `eng:${card}`,
        role: "engineer",
        card_id: card,
        project: "reads",
        machine: "hq",
        runtime: "fake",
        handle: id,
        cwd: home,
        status: "running",
        started_at: 1_000,
      });
      s.recordSessionExit(id, null);
      s.upsertTrackerCard({
        connection: "c",
        linear_id: LinearId.parse(card),
        title: "t",
        state_id: "s-progress",
        state_name: "In Progress",
        url: "",
        refreshed_at: NOW,
      });
      seed(s, card, id);
    });
    rows.push({
      project: "reads",
      card_id: card,
      machine: "hq",
      attention,
      unread_count: 0,
      exit_reason: null,
      blocked_reason: attention === "blocked" ? PROSE : null,
    });
    return id;
  };
  const ids = new Map<string, string>();
  tracker.put("B-1", "In Progress");
  ids.set("B-1", add("B-1", 101, "blocked"));
  const runner = new StubRunner();
  const raised: string[] = [];
  const reply = { exitCode: 0, stdout: "", stderr: "" };
  const deps: CliDeps = {
    clock,
    env: { HOME: home, K: "key" },
    cwd: "/nonexistent",
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: factory,
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => runner,
    git: gitRunner,
    codeHost: () => {
      throw new Error("no code host");
    },
    readStdin: async () => "",
    tick: {
      seams: {
        scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows }), stderr: "" }),
        raiseCap: async (card: string) => {
          raised.push(card);
          const ok = db((s) => s.raiseReviewCap(card));
          return ok ? reply : { exitCode: 3, stdout: "", stderr: "review-cap-limit" };
        },
        spawn: async () => reply,
        worker: {
          live: async () => {
            throw new Error("no worker");
          },
          stopUnit: async () => {
            throw new Error("no worker");
          },
        },
        tell: async () => reply,
      },
    },
  };
  return {
    deps,
    cap: () => db((s) => capOf("normal", s.reviewBudget("B-1"))),
    tracker,
    raised,
    runner,
    ids,
    acts: () => db((s) => s.eventsOfKind("tick.act").map((e) => e.data.action)),
    pass: async () => {
      await main(["tick"], deps);
      clock.advance(120_000);
    },
  };
}

const ID = (w: { ids: Map<string, string> }) => w.ids.get("B-1") ?? "none";

test("a cap refusal after a PASS on an older tree is raised and resumed once", async () => {
  const w = world({ rounds: 9, before: "refused" });
  await w.pass();
  expect(w.raised).toEqual(["B-1"]);
  expect(w.runner.resumes).toEqual([ID(w)]);
  expect(w.acts().sort()).toEqual(["raise-cap", "resume"]);
});

test("tick's own raise runs the real raise-cap and adds the usual three rounds", async () => {
  const w = world({ rounds: 9, before: "refused" });
  const { raiseCap: _own, ...seams } = w.deps.tick?.seams ?? {};
  const branch = cardBranch("B-1", []);
  const argvs: (readonly string[])[] = [];
  const run = async (argv: readonly string[], d: CliDeps) => {
    argvs.push(argv);
    return main(argv, { ...d, cwd: branch.cwd, readChange: branch.readChange });
  };
  await tickCommand([], { ...w.deps, tick: { seams } }, run);
  expect(argvs).toContainEqual(["review", "raise-cap", "B-1"]);
  expect(w.cap()).toBe(12);
});

test("a second pass records no second raise or resume", async () => {
  const w = world({ rounds: 9, before: "refused" });
  await w.pass();
  await w.pass();
  expect(w.raised).toEqual(["B-1"]);
  expect(w.runner.resumes).toEqual([ID(w)]);
  expect(w.acts().sort()).toEqual(["raise-cap", "resume"]);
});

test("a block at the hard cap gets no raise and no resume", async () => {
  const w = world({ rounds: 30, before: "refused", hard: true });
  await w.pass();
  expect(w.acts()).not.toContain("raise-cap");
  expect(w.runner.resumes).toEqual([]);
});

const BASE = "a".repeat(40);
const OLD_TREE = "b".repeat(40);
const NEW_TREE = "c".repeat(40);
// Caused by a fix in a changed file, so the scope freeze of review 10 keeps it blocking.
const FINDING = {
  severity: "major",
  file: "src/a.ts",
  line: 3,
  problem: "wrong",
  fix: "change it",
  criterion_ref: "C1",
  decided_ref: null,
  prior_ref: null,
  caused_by_fix: true,
  unrequested_edit: false,
  evidence: null,
  also: [],
};

/** A card with a round-9 PASS on OLD_TREE, at its cap, and a verified NEW_TREE. */
function reviewRig() {
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  for (let r = 1; r <= 9; r++)
    store.recordReviewVerdict({
      card_id: "A-1",
      base_commit: BASE,
      head_tree: OLD_TREE,
      round: r,
      verdict: r === 9 ? "PASS" : "FAIL",
      findings: "[]",
    });
  const verified = VerifyResult.parse({
    card_id: "A-1",
    base_commit: BASE,
    head_commit: BASE,
    tree_id: NEW_TREE,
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
      tree_id: NEW_TREE,
      passed: true,
      verified_at: 1,
      result: verified,
    },
    "static",
  );
  const reviewer = new FakeReviewer(() =>
    ok({
      message: "",
      usage: null,
      structured: { verdict: "FAIL", findings: [FINDING] },
    }),
  );
  reviewer.autoStructure = false;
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
            headTree: NEW_TREE,
            diff: "diff --git a/src/a.ts b/src/a.ts\n+x\n",
            files: [],
            omitted: [],
          }),
      },
    );
  return { store, reviewer, run };
}

test("after the raise the review flow reviews the current tree and ignores the old PASS", async () => {
  const t = reviewRig();
  // At the cap the flow refuses; the old PASS answers nothing for the new tree.
  const refused = await t.run();
  expect(refused.ok && refused.value.kind === "refused").toBe(true);
  expect(t.reviewer.optionsGiven).toHaveLength(0);
  expect(t.store.reviewPassed("A-1", BASE, OLD_TREE)).toBe(true);
  expect(t.store.reviewPassed("A-1", BASE, NEW_TREE)).toBe(false);
  // After the tick raise, the same flow calls the reviewer for the new tree and uses its verdict.
  raiseCap(t.store, "A-1");
  const reviewed = await t.run();
  expect(reviewed.ok && reviewed.value.kind === "verdict").toBe(true);
  expect(t.reviewer.optionsGiven).toHaveLength(1);
  expect(t.store.reviewPassed("A-1", BASE, NEW_TREE)).toBe(false);
  expect(t.store.latestReviewVerdict("A-1", BASE, NEW_TREE)?.verdict).toBe("FAIL");
});
