/** `devd ship` reads only the pass flag of a build-only verify record, like any other class. */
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

function gitAnswer(args: readonly string[], root: string): string {
  const [cmd = "", ...rest] = args;
  if (cmd === "rev-parse") {
    if (rest.includes("--show-toplevel")) return root;
    if (rest.includes("--git-common-dir")) return join(root, ".git");
    const revs = rest.filter((a) => !a.startsWith("--"));
    return revs.map((r) => (r.endsWith("^{tree}") ? TREE : HEAD)).join("\n");
  }
  if (cmd === "merge-base") return rest.includes("--is-ancestor") ? "" : MAIN;
  const table: Record<string, string> = {
    "symbolic-ref": "devd/A-1",
    config: "git@example.invalid:one.git",
    diff: "d",
    log: "Add the build\n\nThe card adds it.\n",
  };
  return table[cmd] ?? "";
}

async function shipWith(passed: boolean) {
  const root = tempDir("build-only-ship-");
  const home = tempDir("build-only-ship-home-");
  mkdirSync(join(root, ".devd"), { recursive: true });
  writeFileSync(
    join(root, ".devd", "config.json"),
    JSON.stringify({ lint: ["stub-lint"], build_only: ["stub-build"], ship_mode: "direct" }),
  );
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const card = CardId.parse("A-1");
  const result = {
    card_id: "A-1",
    base_commit: MAIN,
    head_commit: HEAD,
    tree_id: TREE,
    passed,
    error_code: passed ? null : "tests-failed",
    detail: passed ? null : "the build command exited with code 2",
    class: "build_only",
    reason: null,
    fix_check: null,
    base_outcomes: null,
    head_outcomes: null,
    attempt: 1,
    duration_ms: 1,
    verified_at: 1,
  };
  store.putVerification(
    { card_id: card, base_commit: MAIN, tree_id: TREE, passed, verified_at: 1, result },
    "static",
  );
  const tracker = new FakeTracker([
    { id: "s-progress", name: "In Progress" },
    { id: "s-review", name: "In Review" },
    { id: "s-done", name: "Done" },
    { id: "s-todo", name: "Todo" },
  ]);
  tracker.put("A-1", "In Progress", "Add a build", "Build it.");
  const access = openConnection(
    CONFIG,
    "p1",
    { DEVD_TEST_KEY_ONE: "sentinel-value-one" },
    fakeFactory({ one: tracker }).factory,
  );
  if (!access.ok) throw new Error(access.error.kind);
  const { shipCard } = await import("../../../src/ship/ship.ts");
  expect(shipCard).toBeDefined();
  try {
    return await shipCard(
      { card: LinearId.parse("A-1"), cwd: root, repo: "example-handle2/one" },
      {
        store,
        clock,
        logger: new MemoryLogger(clock),
        git: async (req: { readonly args: readonly string[] }) =>
          ok({ exitCode: 0, stdout: gitAnswer(req.args, root), stderr: "" }),
        host: () => host,
        tracker: access.value,
        lockDir: join(home, "locks"),
        deadlineMs: 30_000,
        startDeadline: (ms: number) => clockDeadline(new FakeClock(0), ms),
      },
    );
  } finally {
    store.close();
  }
}

test("a failing build_only record is refused with no-verify-pass", async () => {
  const outcome = await shipWith(false);
  expect(outcome.kind).toBe("refused");
  if (outcome.kind === "refused") expect(outcome.refusal.code).toBe("no-verify-pass");
});

test("a passing build_only record is not refused with no-verify-pass", async () => {
  const outcome = await shipWith(true);
  expect(outcome.kind).toBe("refused");
  if (outcome.kind === "refused") expect(outcome.refusal.code).toBe("no-review-pass");
});
