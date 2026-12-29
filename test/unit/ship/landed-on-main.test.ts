/** Work already on the default branch lands against the tip without a review; a diff keeps its review. */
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

type Setup = { head: string; proof: "PASS" | "FAIL" | "none"; proofAt?: string };

async function shipWith(setup: Setup) {
  const root = tempDir("landed-on-main-");
  const home = tempDir("landed-on-main-home-");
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
  store.saveCardText({
    card_id: "A-1",
    connection: "one",
    title: "Add a greeting",
    description: TEXT,
    saved_at: 1,
  });
  store.putVerification(
    {
      card_id: card,
      base_commit: MAIN,
      tree_id: TREE,
      passed: true,
      verified_at: 1,
      result: {
        card_id: "A-1",
        base_commit: MAIN,
        head_commit: setup.head,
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
    },
    "static",
  );
  if (setup.proof !== "none") {
    store.recordProof({
      card: "A-1",
      criterion: 1,
      verdict: setup.proof,
      commit: setup.proofAt ?? MAIN,
      evidence: "ran it at the tip",
      command: "bun test",
      output: "1 pass",
    });
  }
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
          ok({ exitCode: 0, stdout: gitAnswer(req.args, root, setup.head), stderr: "" }),
        host: () => host,
        tracker: access.value,
        lockDir: join(home, "locks"),
        deadlineMs: 30_000,
        startDeadline: (ms: number) => clockDeadline(new FakeClock(0), ms),
      },
    );
    return { outcome, landing: store.landingCommit(card), row: store.getCard(card) };
  } finally {
    store.close();
  }
}

function refusedCode(outcome: Awaited<ReturnType<typeof shipWith>>["outcome"]): string {
  return outcome.kind === "refused" ? outcome.refusal.code : outcome.kind;
}

test("a branch equal to main with criteria proven at the tip lands against the tip", async () => {
  const r = await shipWith({ head: MAIN, proof: "PASS" });
  expect(r.outcome).toEqual({ kind: "merged" });
  expect(r.landing).toBe(MAIN);
  expect(r.row?.merge_time).not.toBeNull();
});

test("a branch with a commit ahead of main still needs a review PASS", async () => {
  const r = await shipWith({ head: AHEAD, proof: "PASS" });
  expect(refusedCode(r.outcome)).toBe("no-review-pass");
  expect(r.landing).toBeNull();
});

test("a branch equal to main whose criteria fail at the tip is not landed", async () => {
  const cases: Setup[] = [
    { head: MAIN, proof: "FAIL" },
    { head: MAIN, proof: "none" },
    { head: MAIN, proof: "PASS", proofAt: AHEAD },
  ];
  for (const setup of cases) {
    const r = await shipWith(setup);
    expect(refusedCode(r.outcome)).toBe("no-review-pass");
    expect(r.landing).toBeNull();
  }
});
