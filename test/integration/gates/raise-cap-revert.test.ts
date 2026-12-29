import { expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { Store } from "../../../src/core/store.ts";
import { readChange } from "../../../src/gates/review/change.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

/**
 * Worst case of the waits in the one test: 10 setup git calls of 5 s each (init, add, commit,
 * worktree add, and add and commit for each of three edits) = 50 s; two raise-cap runs whose
 * diff read is cut at 10 s each = 20 s; cleanup 10 s. The sum is 80 s, below the 90 s of
 * the file budget and of the test timeout.
 */
const GIT_S = 5;
const READ_S = 10;
setDefaultTimeout(90_000);

const IDENT = {
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};

async function git(cwd: string, ...args: string[]): Promise<void> {
  const res = await exec({
    cmd: "git",
    args: ["-C", cwd, ...args],
    purpose: "test: raise-cap fixture git",
    timeoutMs: GIT_S * 1000,
    env: childEnv(cwd, IDENT),
  });
  if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
}

const TEXT = "## Decided\n\nD1 | scope: src/a.ts | topic: t | reason: r\n";

test("raise-cap on a real card branch ignores a file that was edited and then reverted", async () => {
  const repo = tempDir();
  mkdirSync(join(repo, "src"));
  writeFileSync(join(repo, "src/a.ts"), "a\n");
  writeFileSync(join(repo, "src/spawn.ts"), "s\n");
  await git(repo, "init", "-q", "-b", "main");
  await git(repo, "add", "-A");
  await git(repo, "commit", "-q", "-m", "base");
  const dir = join(repo, ".devd", "worktrees", "A-1");
  await git(repo, "worktree", "add", "-q", "-b", "devd/A-1", dir, "main");
  const commit = async (path: string, text: string, message: string) => {
    writeFileSync(join(dir, path), text);
    await git(dir, "add", "-A");
    await git(dir, "commit", "-q", "-m", message);
  };
  await commit("src/a.ts", "a2\n", "edit a");
  await commit("src/spawn.ts", "s2\n", "edit spawn");

  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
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
      projects: { p: { repo, connection: "c" } },
    }),
  );
  const clock = new SupervisedClock(1_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.addSpecReview({
    card_id: "A-1",
    round: 1,
    verdict: "PASS",
    reply: "",
    draft_sha256: createHash("sha256").update(TEXT).digest("hex"),
    draft: TEXT,
  });
  seedSpecState(store, "A-1", "PASS", TEXT);
  // The last review saw spawn.ts, and no review runs after the revert.
  store.appendEvent("review.call", {
    card: "A-1",
    outcome: "FAIL",
    paths: ["src/a.ts", "src/spawn.ts"],
  });
  const tracker = new FakeTracker([{ id: "s", name: "In Progress" }]);
  tracker.put("A-1", "In Progress", "t", TEXT);
  let err = "";
  const deps: CliDeps = {
    clock,
    env: { HOME: home, K: "key" },
    cwd: repo,
    // The real diff read, cut at READ_S seconds so its git children cannot outlast the budget.
    readChange: (path, base, deps) =>
      readChange(path, base, { ...deps, signal: AbortSignal.timeout(READ_S * 1000) }),
    out: () => {},
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: fakeFactory({ c: tracker }).factory,
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("no runner");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("no code host");
    },
    readStdin: async () => "",
  };
  try {
    // With spawn.ts still in the branch diff, the cap stays.
    expect(await main(["review", "raise-cap", "A-1"], deps)).toBe(3);
    expect(err).toContain("src/spawn.ts");
    expect(store.reviewBudget("A-1").cap_extra).toBe(0);
    await commit("src/spawn.ts", "s\n", "revert spawn");
    const events = JSON.stringify(store.eventsOfKind("review.call"));
    expect(await main(["review", "raise-cap", "A-1"], deps)).toBe(0);
    expect(store.reviewBudget("A-1").cap_extra).toBe(3);
    expect(JSON.stringify(store.eventsOfKind("review.call"))).toBe(events);
  } finally {
    store.close();
  }
});
