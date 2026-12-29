/** A card that a red main held at ship is told, and its stopped Engineer resumed, when main is green. */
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
import { baseRedPass, type CheckRun, type RepoWorld } from "../../../src/tick/base-red.ts";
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

async function shipOn(newest: string, test: Run, confirmed = false, times = 1) {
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
    let outcome: unknown = null;
    for (let i = 0; i < times; i++)
      outcome = await shipCard(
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
  } catch (e) {
    store.close();
    throw e;
  }
}

const PASSES: CheckRun = { kind: "done", failed: [] };

/** A tick world where main is at `NEWER` and the check gives `run`. */
function world(store: Store, run: CheckRun): RepoWorld {
  return {
    store,
    repo: ORIGIN,
    runner: async () => run,
    isAncestor: async (a, b) => a === b,
    newest: async () => NEWER,
  };
}

async function heldThrice() {
  return shipOn(MAIN, { exitCode: 0, stdout: "" }, true, 3);
}

test("a card held at ship after a passed verify is named by main.green once", async () => {
  const r = await heldThrice();
  expect(JSON.stringify(r.outcome)).toContain("main-red");
  expect(r.store.baseRedHeldCards(ORIGIN, CHECK)).toEqual(["A-1"]);
  expect(r.store.baseRedHoldOf("A-1")?.check_id).toBe(CHECK);
  await baseRedPass(r.store, [world(r.store, PASSES)]);
  const green = r.store.eventsOfKind("main.green");
  expect(green).toHaveLength(1);
  expect(green[0]?.data.cards).toEqual(["A-1"]);
  const told = r.store.messagesOf(["eng:A-1"]);
  expect(told).toHaveLength(1);
  expect(told[0]?.text).toContain("main is green again");
  await baseRedPass(r.store, [world(r.store, PASSES)]);
  expect(r.store.messagesOf(["eng:A-1"])).toHaveLength(1);
  r.store.close();
});

test("a card that passed a verify after its hold is not named", async () => {
  const r = await heldThrice();
  r.store.appendEvent("verify.attempt", { card: "A-1", outcome: "passed" });
  expect(r.store.baseRedHeldCards(ORIGIN, CHECK)).toEqual([]);
  await baseRedPass(r.store, [world(r.store, PASSES)]);
  expect(r.store.eventsOfKind("main.green")[0]?.data.cards).toEqual([]);
  r.store.close();
});
