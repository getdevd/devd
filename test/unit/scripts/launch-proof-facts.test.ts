/**
 * Three facts that the launch proof report reads: a merge stored by `landedPr` holds the pull
 * request number, an arbiter call that reports tokens stores them in its event, and a task
 * notification is no owner prompt while a typed prompt is one.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { hookCommand } from "../../../src/cli/hook.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { clockDeadline } from "../../../src/core/deadline.ts";
import { CardId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { type FindingReplyRow, Store } from "../../../src/core/store.ts";
import { type Answered, arbiterFor, arbitrate } from "../../../src/gates/review/arbiter.ts";
import type { PriorFinding, StoredFinding } from "../../../src/gates/review/lineage.ts";
import type {
  Reviewer,
  ReviewerError,
  ReviewerFactory,
  ReviewerReply,
} from "../../../src/gates/review/reviewer.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { localLedger } from "../../../src/ship/ledger.ts";
import { landedPr, openCtx } from "../../../src/ship/ship.ts";
import { openConnection } from "../../../src/trackers/cards.ts";
import type { CodeHost, PullRequest, Unreadable } from "../../../src/vcs/code-host.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

describe("a merge stored by landedPr", () => {
  const HEAD = "b".repeat(40);
  const MERGE = "c".repeat(40);
  const ORIGIN = "git@example.invalid:one.git";
  const CONFIG: Config = {
    connections: {
      one: {
        kind: "linear",
        workspace: "personal",
        team: "A",
        api_key_env: "DEVD_TEST_KEY_ONE",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { p1: { repo: "example-handle2/one", connection: "one" } },
  };
  const UNUSED: Unreadable = { kind: "unreadable", detail: "not used" };
  const host: CodeHost = {
    findPr: async () => err({ kind: "request-failed", detail: "not used" }),
    openPr: async () => err({ kind: "request-failed", detail: "not used" }),
    prState: async () => UNUSED,
    checksAt: async () => UNUSED,
    branchRules: async () => UNUSED,
    branchProtection: async () => UNUSED,
    merge: async () => err({ kind: "request-failed", detail: "not used" }),
  };
  const PR: PullRequest = {
    number: 42,
    url: "https://code.example.test/pull/42",
    state: "merged",
    headSha: HEAD,
    body: "",
    mergedAt: 500,
    mergeCommit: MERGE,
    changedFiles: 1,
    createdAt: 0,
  };
  const treeOf = (commit: string) => `${commit.slice(0, 1).repeat(39)}7`;

  test("holds the number of the pull request", async () => {
    const root = tempDir("proof-pr-");
    const home = tempDir("proof-pr-home-");
    mkdirSync(join(root, ".devd"), { recursive: true });
    writeFileSync(
      join(root, ".devd", "config.json"),
      JSON.stringify({
        lint: ["stub-lint"],
        test: ["stub-test", "--all"],
        test_report: ".devd/junit.xml",
        ship_mode: "pr",
      }),
    );
    const clock = new FakeClock(10_000);
    const opened = Store.open(join(home, "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    // A full pass of the merge tree: no verification runs after the merge.
    store.putVerification(
      {
        card_id: CardId.parse("A-0"),
        base_commit: "2".repeat(40),
        tree_id: treeOf(MERGE),
        passed: true,
        verified_at: 1,
        result: {
          card_id: "A-0",
          base_commit: "2".repeat(40),
          tree_id: treeOf(MERGE),
          passed: true,
        },
      },
      "full",
    );
    const tracker = new FakeTracker([
      { id: "s-progress", name: "In Progress" },
      { id: "s-review", name: "In Review" },
      { id: "s-done", name: "Done" },
      { id: "s-todo", name: "Todo" },
    ]);
    tracker.put("A-1", "In Progress", "Add a greeting", "Say hello.");
    const access = openConnection(
      CONFIG,
      "p1",
      { DEVD_TEST_KEY_ONE: "sentinel-value-one" },
      fakeFactory({ one: tracker }).factory,
    );
    if (!access.ok) throw new Error(access.error.kind);
    const git = (args: readonly string[]): string => {
      const [cmd = "", ...rest] = args;
      if (cmd === "rev-parse") {
        if (rest.includes("--show-toplevel")) return root;
        if (rest.includes("--git-common-dir")) return join(root, ".git");
        return rest
          .filter((a) => !a.startsWith("--"))
          .map((r) => {
            const ref = r.replace(/\^\{(tree|commit)\}$/, "");
            const commit = ref.includes("refs/remotes") ? MERGE : ref;
            return r.endsWith("^{tree}") ? treeOf(commit) : commit;
          })
          .join("\n");
      }
      const plain: Record<string, string> = {
        "merge-base": "2".repeat(40),
        "symbolic-ref": "devd/A-1",
        config: ORIGIN,
        remote: ORIGIN,
      };
      return plain[cmd] ?? "";
    };
    const ctx = await openCtx(
      { card: "A-1", cwd: root, repo: "example-handle2/one" },
      {
        store,
        clock,
        logger: new MemoryLogger(clock),
        git: async (req) => ok({ exitCode: 0, stdout: git(req.args), stderr: "" }),
        host: () => host,
        tracker: access.value,
        lockDir: join(home, "locks"),
        deadlineMs: 30_000,
        notice: () => {},
        ledger: localLedger(store),
      },
      clockDeadline(new FakeClock(0), 30_000),
    );
    if (!ctx.ok) throw new Error(`the context did not open: ${ctx.error.code}`);
    const outcome = await landedPr(ctx.value, PR);
    expect(outcome).toEqual({ ok: true, value: { kind: "merged" } });
    expect(store.eventsOfKind("ship.merged").map((e) => e.data)).toEqual([
      { card: "A-1", head: HEAD, merge_commit: MERGE, pr: 42, no_environment: true },
    ]);
    store.close();
  });
});

describe("an arbiter call", () => {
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
  const USAGE = {
    input_tokens: 11,
    cache_read_tokens: 22,
    cache_creation_tokens: 33,
    output_tokens: 44,
  };

  type Reply = Result<ReviewerReply, ReviewerError>;
  async function arbitrateOnce(answer: Reply, limited = false) {
    const clock = new FakeClock(1);
    const events: { kind: string; data: Record<string, unknown> }[] = [];
    const make: ReviewerFactory = (deps) => {
      const one: Reviewer = {
        model: deps.model,
        readsCheckout: false,
        review: async () => answer,
      };
      return one;
    };
    const answered: Answered = { tool: "claude", model: "claude-opus-5-5" };
    const run = arbitrate({
      arbiter: arbiterFor(make, "claude", { clock, logger: new MemoryLogger(clock) }),
      ...(limited ? {} : { answered }),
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
    if (limited) await expect(run).rejects.toThrow();
    else await run;
    return events[0]?.data;
  }
  const holds = (usage: ReviewerReply["usage"]): Reply => {
    const structured = { holds: false, reason: "the code sums both" };
    return ok({
      message: JSON.stringify(structured),
      usage,
      structured,
      model: "claude-sonnet-5-5",
    });
  };

  test("that reports tokens stores them in its event", async () => {
    const event = await arbitrateOnce(holds(USAGE));
    expect(event).toMatchObject(USAGE);
  });

  test("that reports none stores no token field", async () => {
    const event = await arbitrateOnce(holds(null));
    expect(event).toBeDefined();
    expect(Object.keys(event ?? {})).not.toContain("input_tokens");
  });

  test("that met a usage limit after it spent tokens stores them and still waits", async () => {
    const event = await arbitrateOnce(
      err({ kind: "process-failed", detail: "You've hit your usage limit.", usage: USAGE }),
      true,
    );
    expect(event).toMatchObject({ outcome: "limited", ...USAGE });
  });

  test("that met a usage limit and reported no tokens stores nothing", async () => {
    const event = await arbitrateOnce(
      err({ kind: "process-failed", detail: "You've hit your usage limit.", usage: null }),
      true,
    );
    expect(event).toBeUndefined();
  });

  test("that failed after it spent tokens stores them too", async () => {
    const event = await arbitrateOnce(
      err({ kind: "process-failed", detail: "broke", usage: USAGE }),
    );
    expect(event).toMatchObject({ outcome: "failed", ...USAGE });
  });
});

describe("a prompt in the hook", () => {
  const ENG = "88888888-8888-4888-8888-888888888888";

  async function typedInto(prompt: string): Promise<string[]> {
    const home = tempDir();
    mkdirSync(join(home, ".devd"));
    const clock = new FakeClock(1_000_000);
    const dbPath = join(home, ".devd", "devd.db");
    const opened = Store.open(dbPath, clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    opened.value.insertSession({
      session_id: ENG,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "P",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
    opened.value.close();
    const deps: CliDeps = {
      clock,
      env: { HOME: home, DEVD_SESSION_ID: ENG, DEVD_ROLE: "engineer", DEVD_CARD: "A-1" },
      cwd: "/nonexistent",
      out: () => {},
      err: () => {},
      which: () => null,
      tracker: fakeFactory({}).factory,
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("no session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("no ship");
      },
      readStdin: async () =>
        JSON.stringify({
          session_id: ENG,
          cwd: "/w",
          hook_event_name: "UserPromptSubmit",
          prompt,
        }),
    };
    expect(await hookCommand(["UserPromptSubmit"], deps)).toBe(0);
    const again = Store.open(dbPath, clock);
    if (!again.ok) throw new Error("reopen");
    try {
      return again.value.eventsOfKind("owner_prompt").map((e) => String(e.data.source));
    } finally {
      again.value.close();
    }
  }

  test("a task notification stores no owner prompt event", async () => {
    expect(await typedInto("<task-notification>a job ended</task-notification>")).toEqual([]);
  });

  test("a typed prompt stores one", async () => {
    expect(await typedInto("please change the plan")).toEqual(["person"]);
  });
});
