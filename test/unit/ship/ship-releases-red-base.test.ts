/** A ship on a machine with no tick ends an open red-base incident by the release rule before it holds a card. */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { clockDeadline } from "../../../src/core/deadline.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { openConnection } from "../../../src/trackers/cards.ts";
import type { CodeHost, CodeHostError, Unreadable } from "../../../src/vcs/code-host.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const AHEAD = "b".repeat(40);
const MAIN = "2".repeat(40);
const NEWER = "3".repeat(40);
const ORIGIN = "git@example.invalid:one.git";
const CHECK = "tests/red.test.ts";
const TREE = "e".repeat(40);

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

const UNREAD: Unreadable = { kind: "unreadable", detail: "unused" };
const UNUSED: CodeHostError = { kind: "request-failed", detail: "unused" };
const host: CodeHost = {
  findPr: async () => err(UNUSED),
  openPr: async () => err(UNUSED),
  prState: async () => UNREAD,
  checksAt: async () => UNREAD,
  branchRules: async () => UNREAD,
  branchProtection: async () => UNREAD,
  merge: async () => err(UNUSED),
};

const TEXT = [
  "## Acceptance criteria",
  "",
  "C1 | kind: unit | repo: one | run: `bun test` | assert: it works",
  "",
].join("\n");

function gitAnswer(args: readonly string[], root: string, head: string): string {
  const [cmd = "", ...rest] = args;
  if (cmd === "rev-parse") {
    if (rest.includes("--show-toplevel")) return root;
    if (rest.includes("--git-common-dir")) return join(root, ".git");
    const revs = rest.filter((a) => !a.startsWith("--"));
    return revs
      .map((r) => (r.endsWith("^{tree}") ? TREE : r.includes("refs/remotes") ? MAIN : head))
      .join("\n");
  }
  if (cmd === "merge-base") return rest.includes("--is-ancestor") ? "" : MAIN;
  const table: Record<string, string> = {
    "symbolic-ref": "devd/A-1",
    config: "git@example.invalid:one.git",
    diff: "d",
    log: "Add the greeting\n\nThe card adds it.\n",
  };
  return table[cmd] ?? "";
}

type Run = { exitCode: number; stdout: string };

/** Stand-in for git and the test command of the check: main is at `newest`; the test exits as `test`. */
function fakeExec(newest: string, test: Run, ran: string[]) {
  return async (cmd: string, args: readonly string[]) => {
    const out = (exitCode: number, stdout = "") => ({
      pid: 1,
      exitCode,
      signal: null,
      timedOut: false,
      stdout,
      stderr: "",
      truncated: false,
      durationMs: 1,
    });
    if (cmd === "git" && args[0] === "rev-parse") return out(0, `${newest}\n`);
    if (cmd === "git" && args[0] === "ls-tree") return out(0, `${CHECK}\n`);
    if (cmd === "git" && args[0] === "merge-base") return out(newest === MAIN ? 0 : 1);
    if (cmd === "git") return out(0);
    ran.push(cmd);
    return out(test.exitCode, test.stdout);
  };
}

async function shipOn(newest: string, test: Run, confirmed = false) {
  const root = tempDir("red-base-ship-");
  const home = tempDir("red-base-ship-home-");
  mkdirSync(join(root, ".devd"), { recursive: true });
  writeFileSync(
    join(root, ".devd", "config.json"),
    JSON.stringify({
      lint: ["stub-lint"],
      build_only: ["stub-build"],
      ship_mode: "direct",
      test: ["stub-test"],
    }),
  );
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.saveCardText({
    card_id: "A-1",
    connection: "one",
    title: "Add a greeting",
    description: TEXT,
    saved_at: 1,
  });
  const verified = {
    card_id: CardId.parse("A-1"),
    base_commit: MAIN,
    tree_id: TREE,
    passed: true,
    verified_at: 1,
    result: {
      card_id: "A-1",
      base_commit: MAIN,
      head_commit: AHEAD,
      tree_id: TREE,
      passed: true,
      error_code: null,
      detail: null,
      class: "build_only",
      reason: null,
      fix_check: null,
      base_outcomes: null,
      head_outcomes: null,
      attempt: 1,
      duration_ms: 1,
      verified_at: 1,
    },
  };
  store.putVerification(verified, "static");
  store.putVerification(verified, "full");
  store.recordReviewVerdict({
    card_id: "A-1",
    base_commit: MAIN,
    head_tree: TREE,
    round: 1,
    verdict: "PASS",
    findings: "[]",
  });
  store.openBaseRedRow(ORIGIN, MAIN, CHECK, "failed on main");
  if (confirmed) store.putBaseCheck(ORIGIN, MAIN, CHECK, true);
  const tracker = new FakeTracker([
    { id: "s-progress", name: "In Progress" },
    { id: "s-review", name: "In Review" },
    { id: "s-done", name: "Done" },
    { id: "s-todo", name: "Todo" },
  ]);
  tracker.put("A-1", "In Progress", "Add a greeting", TEXT);
  const access = openConnection(
    CONFIG,
    "p1",
    { DEVD_TEST_KEY_ONE: "sentinel-value-one" },
    fakeFactory({ one: tracker }).factory,
  );
  if (!access.ok) throw new Error(access.error.kind);
  const { shipCard } = await import("../../../src/ship/ship.ts");
  const ran: string[] = [];
  try {
    const outcome = await shipCard(
      { card: LinearId.parse("A-1"), cwd: root, repo: "example-handle2/one" },
      {
        store,
        clock,
        logger: new MemoryLogger(clock),
        git: async (req: { readonly args: readonly string[] }) =>
          ok({
            exitCode: 0,
            stdout: req.args.includes("--reverse")
              ? `${AHEAD}\x1fAdd the greeting\n\nThe card adds it.\x1e`
              : req.args[0] === "remote"
                ? ORIGIN
                : gitAnswer(req.args, root, AHEAD),
            stderr: "",
          }),
        host: () => host,
        tracker: access.value,
        lockDir: join(home, "locks"),
        deadlineMs: 30_000,
        startDeadline: (ms: number) => clockDeadline(new FakeClock(0), ms),
        baseRed: {
          env: { DEVD_HOME: home },
          timeoutMs: 60 * 1000,
          exec: fakeExec(newest, test, ran),
        },
      },
    );
    return {
      outcome,
      rows: store.openBaseRed(ORIGIN),
      ran,
      store,
      green: store.eventsOfKind("main.green"),
    };
  } finally {
    store.close();
  }
}

const held = (o: { kind: string; reason?: string }) => o.kind === "held" && o.reason === "main-red";

test("a newer main where the check passes releases the row and does not hold", async () => {
  const r = await shipOn(NEWER, { exitCode: 0, stdout: "" });
  expect(held(r.outcome)).toBe(false);
  expect(r.rows).toHaveLength(0);
  expect(r.green).toHaveLength(1);
});

test("a newer main where the check fails moves the row and holds", async () => {
  const r = await shipOn(NEWER, { exitCode: 1, stdout: `failed unit file: ${CHECK} (exit 1)\n` });
  expect(JSON.stringify(r.outcome)).toContain("main-red");
  expect(r.rows.map((x) => x.base_commit)).toEqual([NEWER]);
  expect(r.green).toHaveLength(0);
});

test("main still at the incident commit, with no stored answer, is checked and does not hold", async () => {
  const r = await shipOn(MAIN, { exitCode: 0, stdout: "" });
  expect(held(r.outcome)).toBe(false);
  expect(r.ran).toHaveLength(1);
  expect(r.rows).toHaveLength(0);
});

test("main still at the incident commit, with a stored failure, runs nothing and holds", async () => {
  const r = await shipOn(MAIN, { exitCode: 0, stdout: "" }, true);
  expect(JSON.stringify(r.outcome)).toContain("main-red");
  expect(r.ran).toEqual([]);
  expect(r.rows.map((x) => x.base_commit)).toEqual([MAIN]);
});
