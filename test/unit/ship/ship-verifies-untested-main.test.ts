/** After a PR merge, `devd ship` runs the full verification on a main that no full pass covers. */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { clockDeadline } from "../../../src/core/deadline.ts";
import { CardId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type LandedLedger, localLedger } from "../../../src/ship/ledger.ts";
import { landedPr, openCtx } from "../../../src/ship/ship.ts";
import { openConnection } from "../../../src/trackers/cards.ts";
import type { CodeHost, PullRequest, Unreadable } from "../../../src/vcs/code-host.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HEAD = "b".repeat(40);
const MERGE = "c".repeat(40);
const NEWER = "d".repeat(40);
const OLD_MAIN = "2".repeat(40);
const ORIGIN = "git@example.invalid:one.git";
const CHECK = "tests/red.test.ts";
const treeOf = (commit: string) => `${commit.slice(0, 1).repeat(39)}7`;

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
const unusedHost: CodeHost = {
  findPr: async () => err({ kind: "request-failed", detail: "not used" }),
  openPr: async () => err({ kind: "request-failed", detail: "not used" }),
  prState: async () => UNUSED,
  checksAt: async () => UNUSED,
  branchRules: async () => UNUSED,
  branchProtection: async () => UNUSED,
  merge: async () => err({ kind: "request-failed", detail: "not used" }),
};

type Run = { exitCode: number; stdout: string; timedOut?: boolean };

const PR: PullRequest = {
  number: 1,
  url: "https://code.example.test/pull/1",
  state: "merged",
  headSha: HEAD,
  body: "",
  mergedAt: 500,
  mergeCommit: MERGE,
  changedFiles: 1,
  createdAt: 0,
};

/**
 * A merged PR whose merge commit is `MERGE`; main is at `newest`. `passedTrees` hold a full pass
 * before the call. `test` is what the full test command does; the base re-run of a failed
 * file (`stub-test` with ids) fails the same way.
 */
async function landWith(opts: {
  newest?: string;
  passedTrees?: string[];
  test?: Run;
  ledger?: (store: Store) => LandedLedger;
}) {
  const newest = opts.newest ?? MERGE;
  const test = opts.test ?? { exitCode: 0, stdout: "" };
  const root = tempDir("untested-main-");
  const home = tempDir("untested-main-home-");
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
  for (const [i, tree] of (opts.passedTrees ?? []).entries()) {
    const row = {
      card_id: CardId.parse("A-0"),
      base_commit: OLD_MAIN,
      tree_id: tree,
      passed: true,
      verified_at: 1 + i,
      result: {
        card_id: "A-0",
        base_commit: OLD_MAIN,
        tree_id: tree,
        passed: true,
      },
    };
    store.putVerification(row, "full");
  }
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
          const commit = ref.includes("refs/remotes") ? newest : ref;
          return r.endsWith("^{tree}") ? treeOf(commit) : commit;
        })
        .join("\n");
    }
    const plain: Record<string, string> = {
      "merge-base": OLD_MAIN,
      "symbolic-ref": "devd/A-1",
      config: ORIGIN,
      remote: ORIGIN,
    };
    return plain[cmd] ?? "";
  };
  const ran: string[] = [];
  const gitText: Record<string, string> = {
    "rev-parse": `${newest}\n`,
    "ls-tree": `${CHECK}\n`,
    config: `${ORIGIN}\n`,
  };
  const exec = async (cmd: string, args: readonly string[]) => {
    const out = (exitCode: number, stdout = "", timedOut = false) => ({
      pid: 1,
      exitCode,
      signal: null,
      timedOut,
      stdout,
      stderr: "",
      truncated: false,
      durationMs: 1,
    });
    if (cmd === "git" && args.includes("worktree") && args.includes("add"))
      ran.push(`checkout:${args.at(-1)}`);
    if (cmd === "git") return out(0, gitText[args[0] ?? ""] ?? "");
    // `sh -c` is the full run of the commit; `stub-test <ids>` is the re-run on the base.
    ran.push(cmd === "sh" ? `full:${args.join(" ")}` : `ids:${args.join(" ")}`);
    return out(test.exitCode, test.stdout, test.timedOut ?? false);
  };
  const notes: string[] = [];
  const ctx = await openCtx(
    { card: "A-1", cwd: root, repo: "example-handle2/one" },
    {
      store,
      clock,
      logger: new MemoryLogger(clock),
      git: async (req) => ok({ exitCode: 0, stdout: git(req.args), stderr: "" }),
      host: () => unusedHost,
      tracker: access.value,
      lockDir: join(home, "locks"),
      deadlineMs: 30_000,
      notice: (line) => notes.push(line),
      baseRed: { env: { DEVD_HOME: home }, timeoutMs: 60 * 1000, exec },
      ...(opts.ledger === undefined ? {} : { ledger: opts.ledger(store) }),
    },
    clockDeadline(new FakeClock(0), 30_000),
  );
  if (!ctx.ok) throw new Error(`the context did not open: ${ctx.error.code}`);
  const outcome = await landedPr(ctx.value, PR);
  return { outcome, ran, notes, store, full: (tree: string) => store.hasFullPassOfTree(tree) };
}

const checkouts = (ran: string[]) => ran.filter((r) => r.startsWith("checkout:"));
const fulls = (ran: string[]) => ran.filter((r) => r.startsWith("full:"));

test("a merge whose tree has a stored full pass starts no verification", async () => {
  const r = await landWith({ passedTrees: [treeOf(MERGE)] });
  expect(r.outcome).toEqual({ ok: true, value: { kind: "merged" } });
  expect(r.ran).toEqual([]);
  r.store.close();
});

test("a merge whose tree has no full pass runs one full verification and stores its pass", async () => {
  const r = await landWith({ passedTrees: [treeOf(OLD_MAIN)] });
  expect(r.outcome).toEqual({ ok: true, value: { kind: "merged" } });
  expect(fulls(r.ran)).toHaveLength(1);
  expect(fulls(r.ran)[0]).toContain("stub-test");
  expect(checkouts(r.ran)).toEqual([`checkout:${MERGE}`]);
  expect(r.full(treeOf(MERGE))).toBe(true);
  r.store.close();
});

test("when main moved again, the newest main is verified once and no older one", async () => {
  const r = await landWith({ newest: NEWER });
  expect(fulls(r.ran)).toHaveLength(1);
  expect(checkouts(r.ran)).toEqual([`checkout:${NEWER}`]);
  expect(r.full(treeOf(NEWER))).toBe(true);
  expect(r.full(treeOf(MERGE))).toBe(false);
  r.store.close();
});

test("a failed full verification records a red main and the card stays landed", async () => {
  const r = await landWith({
    test: { exitCode: 1, stdout: `failed unit file: ${CHECK} (exit 1)\n` },
  });
  expect(r.outcome).toEqual({ ok: true, value: { kind: "merged" } });
  expect(r.full(treeOf(MERGE))).toBe(false);
  // The stand-in git answers every repo-key read with the commit, so the incident is keyed by it.
  expect(r.store.openBaseRed(MERGE).map((x) => [x.check_id, x.base_commit])).toEqual([
    [CHECK, MERGE],
  ]);
  r.store.close();
});

test("a verification that ends without a result leaves the card landed and stores no pass", async () => {
  const r = await landWith({ test: { exitCode: 1, stdout: "", timedOut: true } });
  expect(r.outcome).toEqual({ ok: true, value: { kind: "merged" } });
  expect(r.full(treeOf(MERGE))).toBe(false);
  expect(r.store.openBaseRed(MERGE)).toEqual([]);
  r.store.close();
});

test("a store that fails to answer leaves the card landed and runs nothing", async () => {
  const r = await landWith({
    ledger: (store) => ({
      ...localLedger(store),
      hasFullPass: async () => err("HQ down, retry"),
    }),
  });
  expect(r.outcome).toEqual({ ok: true, value: { kind: "merged" } });
  expect(r.ran).toEqual([]);
  r.store.close();
});

test("a failed full verification that names no test file still records a red main", async () => {
  const r = await landWith({ test: { exitCode: 1, stdout: "the runner crashed\n" } });
  expect(r.outcome).toEqual({ ok: true, value: { kind: "merged" } });
  expect(r.full(treeOf(MERGE))).toBe(false);
  expect(r.store.openBaseRed(ORIGIN).map((x) => [x.check_id, x.base_commit])).toEqual([
    ["full-suite", MERGE],
  ]);
  r.store.close();
});

test("the red-main runner settles a whole-suite incident by running the full test command", async () => {
  const { checkoutRunner, WHOLE_SUITE_CHECK } = await import("../../../src/tick/base-red.ts");
  const calls: string[] = [];
  const answer = (exitCode: number) => async (cmd: string, args: readonly string[]) => {
    calls.push([cmd, ...args].join(" "));
    return {
      pid: 1,
      exitCode,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: "",
      truncated: false,
      durationMs: 1,
    };
  };
  const runFor = (exitCode: number) =>
    checkoutRunner({
      root: tempDir("whole-suite-"),
      testCmd: ["stub-test", "--all"],
      exec: async (cmd, args) => answer(cmd === "git" ? 0 : exitCode)(cmd, args),
      timeoutMs: 60 * 1000,
      scratchEnv: { DEVD_HOME: tempDir("whole-suite-home-") },
    })(MERGE, [WHOLE_SUITE_CHECK]);
  expect(await runFor(0)).toEqual({ kind: "done", failed: [] });
  const red = await runFor(1);
  expect(red.kind === "done" ? red.failed : []).toEqual([WHOLE_SUITE_CHECK]);
  expect(calls.filter((c) => c.startsWith("stub-test"))).toEqual([
    "stub-test --all",
    "stub-test --all",
  ]);
});
