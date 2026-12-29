/** A red main that a worker finds is stored once on HQ, and the worker holds cards from there. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hqIncidents } from "../../../src/cli/hq-incidents.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { clockDeadline } from "../../../src/core/deadline.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import { HQ_OWNED, Store } from "../../../src/core/store.ts";
import {
  type BaseRedDeps,
  baseRedReply,
  type CheckRun,
  type IncidentLedger,
  warnedReply,
} from "../../../src/tick/base-red.ts";
import { openConnection } from "../../../src/trackers/cards.ts";
import type { CodeHost, CodeHostError, Unreadable } from "../../../src/vcs/code-host.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { HqWorld, workerCall } from "../../helpers/hq-world.ts";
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

async function shipOn(
  newest: string,
  test: Run,
  incidents: IncidentLedger | undefined,
  ran: string[],
) {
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
        ...(incidents === undefined ? {} : { incidents }),
        baseRed: {
          env: { DEVD_HOME: home },
          timeoutMs: 60 * 1000,
          exec: fakeExec(newest, test, ran),
        },
      },
    );
    return outcome;
  } finally {
    store.close();
  }
}

const REPO = "git@example.invalid:o/app.git";
const B = "b".repeat(40);
const B2 = "d".repeat(40);
const B3 = "e".repeat(40);
const B4 = "f".repeat(40);
const T = "test/t.test.ts";
const HISTORY = [B, B2, B3];
const isAncestor = async (a: string, of: string) =>
  HISTORY.indexOf(a) !== -1 && HISTORY.indexOf(a) <= HISTORY.indexOf(of);

/** A worker: its own store, HQ's store behind the fake ssh, and a runner that fails as told. */
function worker(failsOn: Record<string, string[]>, flakyOnce = false) {
  const clock = new FakeClock(1_000);
  const world = new HqWorld(clock);
  const opened = Store.open(join(tempDir("worker-home-"), "devd.db"), clock, { hqOwned: HQ_OWNED });
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const incidents = hqIncidents(workerCall(world), clock);
  const timeouts = new Set<string>();
  const runs: string[] = [];
  let calls = 0;
  const runner = async (commit: string, ids: readonly string[]): Promise<CheckRun> => {
    runs.push(commit);
    calls++;
    if (timeouts.has(commit)) return { kind: "timeout" };
    // A flaky test fails the first run and passes the second.
    if (flakyOnce) return { kind: "done", failed: calls === 1 ? [...ids] : [] };
    return { kind: "done", failed: ids.filter((id) => failsOn[commit]?.includes(id)) };
  };
  const deps: BaseRedDeps = { store, incidents, repo: REPO, runner, isAncestor };
  const hq = {
    rows: () => world.store((s) => s.openBaseRed(REPO)),
    red: () => world.store((s) => s.eventsOfKind("main.red")),
    flaky: () => world.store((s) => s.eventsOfKind("verify.flaky")),
    timeout: () => world.store((s) => s.eventsOfKind("base-check.timeout")),
    told: () => world.store((s) => s.messagesOf(["em"])),
  };
  return { clock, world, store, incidents, deps, hq, timeouts, runs };
}

const ask = { base: B, failing: [T], evidence: "evidence.txt" };

describe("a worker stores a red base on HQ", () => {
  test("a test that fails twice on the base is one incident on HQ and none on the worker", async () => {
    const w = worker({ [B]: [T] });
    const reply = await baseRedReply(w.deps, ask);
    expect(reply.red).toEqual([T]);
    expect(w.hq.rows()).toHaveLength(1);
    expect(w.hq.red()).toHaveLength(1);
    expect(w.hq.told()).toHaveLength(1);
    expect(w.hq.told()[0]?.text).toContain("urgent bug card");
    expect(w.store.openBaseRed(REPO)).toHaveLength(0);
    expect(w.store.eventsOfKind("main.red")).toHaveLength(0);
    expect(w.store.messagesOf(["em"])).toHaveLength(0);
    expect(w.runs).toEqual([B, B]);
  });

  test("a second card on the same red test adds nothing, and both are held", async () => {
    const w = worker({ [B]: [T] });
    const first = await baseRedReply(w.deps, ask);
    const second = await baseRedReply(w.deps, ask);
    expect(first.red).toEqual([T]);
    expect(second.red).toEqual([T]);
    expect(second.text).toBe(first.text);
    expect(w.hq.rows()).toHaveLength(1);
    expect(w.hq.red()).toHaveLength(1);
    expect(w.hq.told()).toHaveLength(1);
  });

  test("a call sent twice adds nothing", async () => {
    const w = worker({});
    const send = async () => {
      await w.incidents.open(REPO, B, T, "evidence");
      await w.incidents.flaky(REPO, B, T, "one", "two");
      await w.incidents.timeout(REPO, B, [T]);
    };
    await send();
    const told = w.hq.told().length;
    await send();
    expect(w.hq.told()).toHaveLength(told);
    expect(w.hq.rows()).toHaveLength(1);
    expect(w.hq.red()).toHaveLength(1);
    expect(w.hq.flaky()).toHaveLength(1);
    expect(w.hq.timeout()).toHaveLength(1);
  });

  test("a test that passes on the base opens no incident and stays the card's own", async () => {
    const w = worker({ [B]: [] });
    const reply = await baseRedReply(w.deps, ask);
    expect(reply.red).toEqual([]);
    expect(reply.own).toEqual([T]);
    expect(w.hq.rows()).toHaveLength(0);
    expect(w.hq.red()).toHaveLength(0);
    expect(w.hq.told()).toHaveLength(0);
  });

  test("a test that fails once and passes once is flaky on HQ and opens no incident", async () => {
    const w = worker({}, true);
    const reply = await baseRedReply(w.deps, ask);
    expect(reply.red).toEqual([]);
    expect(w.hq.flaky()).toHaveLength(1);
    expect(w.hq.rows()).toHaveLength(0);
    expect(w.store.eventsOfKind("verify.flaky")).toHaveLength(0);
  });

  test("a base run that times out is stored on HQ", async () => {
    const w = worker({ [B]: [T] });
    w.timeouts.add(B);
    const reply = await baseRedReply(w.deps, ask);
    expect(reply.red).toEqual([]);
    expect(w.hq.timeout()).toHaveLength(1);
    expect(w.store.eventsOfKind("base-check.timeout")).toHaveLength(0);
    expect(w.hq.rows()).toHaveLength(0);
  });

  test("a local write to base_red on a worker fails", () => {
    const w = worker({});
    expect(() => w.store.openBaseRedRow(REPO, B, T, "e")).toThrow("owned by HQ");
  });

  test("a late retry of an open call cannot reopen an incident that HQ released", async () => {
    const w = worker({});
    await w.incidents.open(REPO, B, T, "e");
    w.world.store((s) => s.moveBaseRed(REPO, T, B2, "e2"));
    w.world.store((s) => s.releaseBaseRed(REPO, T, B3));
    await w.incidents.open(REPO, B, T, "e");
    await w.incidents.open(REPO, B2, T, "e2");
    expect(w.hq.rows()).toHaveLength(0);
    expect(w.hq.red()).toHaveLength(1);
    expect(w.hq.told()).toHaveLength(1);
    // A later cycle does not make the commits of the first one new again.
    await w.incidents.open(REPO, B3, T, "e3");
    w.world.store((s) => s.releaseBaseRed(REPO, T, B4));
    await w.incidents.open(REPO, B2, T, "e2");
    expect(w.hq.rows()).toHaveLength(0);
    expect(w.hq.red()).toHaveLength(2);
    expect(w.hq.told()).toHaveLength(2);
  });

  test("after HQ released the incident, a newer main that fails opens it again", async () => {
    const w = worker({ [B]: [T], [B3]: [T] });
    await baseRedReply(w.deps, ask);
    w.world.store((s) => s.releaseBaseRed(REPO, T, B2));
    expect(w.hq.rows()).toHaveLength(0);
    const again = await baseRedReply(w.deps, { ...ask, base: B3 });
    expect(again.red).toEqual([T]);
    expect(w.hq.rows().map((r) => r.base_commit)).toEqual([B3]);
    expect(w.hq.red()).toHaveLength(2);
    expect(w.hq.told()).toHaveLength(2);
  });
});

describe("when HQ does not answer", () => {
  test("the card is not held and one warning names the reason", async () => {
    const w = worker({ [B]: [T] });
    w.world.failIf = () => ({ kind: "unreachable", detail: "no route to hq" });
    const warned: string[] = [];
    const reply = await warnedReply(w.deps, ask, (line) => warned.push(line));
    expect(reply).toBeNull();
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain("HQ did not take the red base check");
    expect(warned[0]).toContain("HQ down");
    expect(w.store.openBaseRed(REPO)).toHaveLength(0);
  });
});

describe("a machine with no HQ", () => {
  test("stores the incident locally as before", async () => {
    const clock = new FakeClock(1_000);
    const opened = Store.open(join(tempDir("local-home-"), "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    const runner = async (_c: string, ids: readonly string[]): Promise<CheckRun> => ({
      kind: "done",
      failed: [...ids],
    });
    const reply = await baseRedReply({ store, repo: REPO, runner, isAncestor }, ask);
    expect(reply.red).toEqual([T]);
    expect(store.openBaseRed(REPO)).toHaveLength(1);
    expect(store.eventsOfKind("main.red")).toHaveLength(1);
    expect(store.messagesOf(["em"])).toHaveLength(1);
  });
});

describe("a ship on a worker", () => {
  test("holds a card for an incident of HQ, runs no base test, and lets go once HQ released it", async () => {
    const w = worker({});
    await w.incidents.open(ORIGIN, MAIN, CHECK, "failed on main");
    const ran: string[] = [];
    const held = await shipOn(MAIN, { exitCode: 0, stdout: "" }, w.incidents, ran);
    expect(JSON.stringify(held)).toContain("main-red");
    // Main moved on and its check would pass, but the worker runs none: HQ's tick ends it.
    const later = await shipOn(NEWER, { exitCode: 0, stdout: "" }, w.incidents, ran);
    expect(JSON.stringify(later)).toContain("main-red");
    expect(ran).toEqual([]);
    expect(w.world.store((st) => st.openBaseRed(ORIGIN))).toHaveLength(1);
    w.world.store((s) => s.releaseBaseRed(ORIGIN, CHECK, NEWER));
    const free = await shipOn(NEWER, { exitCode: 0, stdout: "" }, w.incidents, ran);
    expect(JSON.stringify(free)).not.toContain("main-red");
    expect(ran).toEqual([]);
  });
});
