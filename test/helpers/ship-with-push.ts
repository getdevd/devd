/** A direct-mode `shipCard` call on a fake git runner and a fake deadline clock. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../src/core/clock.ts";
import type { Config } from "../../src/core/config.ts";
import { clockDeadline } from "../../src/core/deadline.ts";
import { CardId, LinearId } from "../../src/core/ids.ts";
import { MemoryLogger } from "../../src/core/log.ts";
import { err, ok } from "../../src/core/result.ts";
import { Store } from "../../src/core/store.ts";
import { SHIP_DEADLINE_MS, shipCard } from "../../src/ship/ship.ts";
import { openConnection } from "../../src/trackers/cards.ts";
import type { CodeHost, CodeHostError, Unreadable } from "../../src/vcs/code-host.ts";
import { VerifyResult } from "../../src/verify/verify.ts";
import { FakeTracker, fakeFactory } from "./fake-tracker.ts";
import { tempDir } from "./tmp.ts";

const HEAD = "b".repeat(40);
const MAIN = "2".repeat(40);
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
  projects: { p1: { repo: "/r/example-handle2/one", connection: "one" } },
};

const UNUSED: CodeHostError = { kind: "request-failed", detail: "direct mode never asks the host" };
const UNREAD: Unreadable = { kind: "unreadable", detail: UNUSED.detail };
class UnusedHost implements CodeHost {
  async findPr() {
    return err(UNUSED);
  }
  async openPr() {
    return err(UNUSED);
  }
  async prState() {
    return UNREAD;
  }
  async checksAt() {
    return UNREAD;
  }
  async branchRules() {
    return UNREAD;
  }
  async branchProtection() {
    return UNREAD;
  }
  async merge() {
    return err(UNUSED);
  }
}
const unusedHost = new UnusedHost();

const STAGES: readonly ("static" | "full")[] = ["static", "full"];

/** Stores a passed verify (both stages) and a review PASS for the card at the fake key. */
function storePasses(store: Store): void {
  const result = VerifyResult.parse({
    card_id: "A-1",
    base_commit: MAIN,
    head_commit: MAIN,
    tree_id: TREE,
    passed: true,
    error_code: null,
    detail: null,
    class: "no_behaviour",
    reason: "a test fixture",
    fix_check: null,
    base_outcomes: null,
    head_outcomes: null,
    attempt: 1,
    duration_ms: 10,
    verified_at: 500,
  });
  for (const stage of STAGES) {
    store.putVerification(
      {
        card_id: CardId.parse("A-1"),
        base_commit: MAIN,
        tree_id: TREE,
        passed: true,
        verified_at: 500,
        result,
      },
      stage,
      "",
    );
  }
  store.recordReviewVerdict({
    card_id: "A-1",
    base_commit: MAIN,
    head_tree: TREE,
    round: 1,
    verdict: "PASS",
    findings: "[]",
  });
}

const TABLE: Readonly<Record<string, string>> = {
  "symbolic-ref": "devd/A-1",
  config: "git@example.invalid:one.git",
  diff: "d",
  log: "Add the greeting\n\nThe card adds it.\n",
};

function revParse(root: string, rest: readonly string[]): string {
  if (rest.includes("--show-toplevel")) return root;
  if (rest.includes("--git-common-dir")) return join(root, ".git");
  return rest
    .filter((a) => !a.startsWith("--"))
    .map((r) => (r.endsWith("^{tree}") ? TREE : HEAD))
    .join("\n");
}

/** Runs one direct-mode ship call whose push takes `pushMs` of fake time. */
export async function shipWithPush(pushMs: number) {
  const root = tempDir("ship-deadline-");
  const home = tempDir("ship-deadline-home-");
  mkdirSync(join(root, ".devd"), { recursive: true });
  writeFileSync(
    join(root, ".devd", "config.json"),
    JSON.stringify({
      lint: ["stub-lint"],
      test: ["stub-test"],
      test_report: ".devd/junit.xml",
      ship_mode: "direct",
    }),
  );
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  storePasses(store);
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
  const deadlineClock = new FakeClock(0);
  const calls: string[] = [];
  const answer = (cmd: string, rest: readonly string[]): string => {
    if (cmd === "rev-parse") return revParse(root, rest);
    if (cmd === "merge-base") return rest.includes("--is-ancestor") ? "" : MAIN;
    if (cmd === "log" && rest.includes("--reverse")) {
      return `${HEAD}\x1fAdd the greeting\n\nThe card adds it.\n\x1e`;
    }
    return TABLE[cmd] ?? "";
  };
  const runner = async (req: { readonly args: readonly string[] }) => {
    const [cmd = "", ...rest] = req.args;
    calls.push(cmd);
    if (cmd === "push") {
      // Let the caller start waiting on the deadline first: the push takes its time while it waits.
      await Promise.resolve();
      deadlineClock.advance(pushMs);
    }
    return ok({ exitCode: 0, stdout: answer(cmd, rest), stderr: "" });
  };
  try {
    const outcome = await shipCard(
      { card: LinearId.parse("A-1"), cwd: root, repo: "/r/example-handle2/one" },
      {
        store,
        clock,
        logger: new MemoryLogger(clock),
        git: runner,
        host: () => unusedHost,
        tracker: access.value,
        lockDir: join(home, "locks"),
        deadlineMs: SHIP_DEADLINE_MS,
        startDeadline: (ms: number) => clockDeadline(deadlineClock, ms),
      },
    );
    return { outcome, calls };
  } finally {
    store.close();
  }
}
