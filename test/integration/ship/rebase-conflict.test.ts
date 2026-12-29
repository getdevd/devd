import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { clockDeadline } from "../../../src/core/deadline.ts";
import { err, ok } from "../../../src/core/result.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { type GitRunner, type GitRunnerFactory, gitRunner, ShipGit } from "../../../src/vcs/git.ts";
import { exec } from "../../helpers/cli.ts";
import { inClone } from "../../helpers/clone-config.ts";
import { FakeCodeHost } from "../../helpers/fake-code-host.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { ShipRepo, storeReview, storeVerify, withStore } from "../../helpers/ship-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

// The worst chain of waits in one test: one ship call, cut by the ship deadline (30 s), then
// the conflict listing (5 s) and the abort (10 s) past it, plus about 5 s of setup (repo copy,
// commits, a push). The sum is 50 s: below the 55 s test timeout and the file's budget_s of 60.
setDefaultTimeout(55_000);

const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done" },
];

const config = {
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

/** A repo whose default branch and card branch both change every file in `names`. */
async function conflicted(
  names: readonly string[],
  runner?: (g: GitRunnerFactory) => GitRunnerFactory,
) {
  const start = Object.fromEntries(names.map((n) => [n, "start\n"]));
  const repo = await ShipRepo.create(
    start,
    lastingTempDir("devd-ship-", () => {}),
  );
  repo.config({});
  await repo.commit(
    Object.fromEntries(names.map((n) => [n, "card\n"])),
    "Change the files on the card\n\nThe card edits them.",
  );
  mkdirSync(join(repo.home, ".devd"), { recursive: true });
  writeFileSync(join(repo.home, ".devd", "config.json"), JSON.stringify(inClone(config, repo.dir)));
  const tracker = new FakeTracker(STATES);
  tracker.put("A-1", "In Progress", "Change files", "The files change.");
  const { factory } = fakeFactory({ one: tracker });
  const clock = new SupervisedClock(10_000);
  const host = new FakeCodeHost(repo.remote, clock);
  const dbPath = join(repo.home, ".devd", "devd.db");
  const key = await repo.key();
  withStore(dbPath, (s) => {
    storeVerify(s, "A-1", key, true);
    storeReview(s, "A-1", key, "PASS");
  });
  const head = await repo.git(["rev-parse", "HEAD"]);
  await repo.gitIn(repo.other, ["pull", "-q", "--ff-only", "origin", "main"]);
  await repo.commit(
    Object.fromEntries(names.map((n) => [n, "main\n"])),
    "Change the files on main",
    repo.other,
  );
  await repo.gitIn(repo.other, ["push", "-q", "origin", "main"]);
  let out = "";
  const deps: CliDeps = {
    clock,
    env: { ...repo.env(), DEVD_TEST_KEY_ONE: "sentinel-value-one" },
    cwd: repo.dir,
    out: (t) => {
      out += t;
    },
    err: () => {},
    which: () => null,
    tracker: factory,
    reviewer: new FakeReviewer(() => ok({ message: "{}", usage: null })).factory(),
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("these tests never start a session");
    },
    git: (d) => (runner === undefined ? gitRunner(d) : runner(gitRunner)(d)),
    codeHost: host.factory(),
    readStdin: async () => "",
  };
  const mainCommit = await repo.remoteRef("refs/heads/main");
  await main(["ship", "A-1", "--project", "p1"], deps);
  const events = withStore(dbPath, (s) => s.listEvents().filter((e) => e.kind === "ship.call"));
  return { repo, out: out.trim(), head, events, mainCommit };
}

const noRebaseInProgress = (repo: ShipRepo) =>
  !existsSync(join(repo.dir, ".git", "rebase-merge")) &&
  !existsSync(join(repo.dir, ".git", "rebase-apply"));

describe("devd ship: the conflicted files of a rebase-conflict refusal", () => {
  test.concurrent("a conflicting file is named in the refusal and the event, and the branch is untouched", async () => {
    const t = await conflicted(["a.txt"]);
    expect(t.out).toStartWith("refused rebase-conflict");
    expect(t.out).toContain("conflicts in a.txt");
    expect(t.events.at(-1)?.data).toMatchObject({
      reason: expect.stringContaining("conflicts in a.txt"),
    });
    expect(await t.repo.git(["rev-parse", "HEAD"])).toBe(t.head);
    expect(noRebaseInProgress(t.repo)).toBe(true);
  });

  test.concurrent("two files are listed sorted", async () => {
    // Git lists sorted already: the runner hands back the paths reversed.
    const t = await conflicted(["b.txt", "a.txt"], (real) => (deps) => {
      const run = real(deps);
      return async (req) => {
        const res = await run(req);
        if (!req.args.includes("--diff-filter=U") || !res.ok) return res;
        const reversed = res.value.stdout.trim().split("\n").reverse().join("\n");
        return ok({ ...res.value, stdout: `${reversed}\n` });
      };
    });
    expect(t.out).toContain("conflicts in a.txt, b.txt");
  });

  test.concurrent("twelve files list the first ten and the count of the rest", async () => {
    const names = Array.from({ length: 12 }, (_, i) => `f${String(i + 1).padStart(2, "0")}.txt`);
    const t = await conflicted(names);
    expect(t.out).toContain(`conflicts in ${names.slice(0, 10).join(", ")}, and 2 more`);
    expect(t.out).not.toContain("f11.txt");
  });

  test.concurrent("a failed file listing still refuses with the old detail and aborts the rebase", async () => {
    const t = await conflicted(["a.txt"], (real) => (deps) => {
      const run = real(deps);
      return async (req) => (req.args.includes("--diff-filter=U") ? err("diff broke") : run(req));
    });
    expect(t.out).toStartWith("refused rebase-conflict");
    expect(t.out).not.toContain("conflicts in");
    const detail = `the card does not rebase cleanly onto ${t.mainCommit.slice(0, 12)}`;
    expect(t.out).toStartWith(`refused rebase-conflict: ${detail}. Valid:`);
    expect(t.events.at(-1)?.data).toMatchObject({ reason: `rebase-conflict: ${detail}` });
    expect(await t.repo.git(["rev-parse", "HEAD"])).toBe(t.head);
    expect(noRebaseInProgress(t.repo)).toBe(true);
  });
});

describe("ShipGit.rebase: the abort after a listing that used up the deadline", () => {
  test("the real abort still runs: HEAD is restored and no rebase state is left", async () => {
    const repo = await ShipRepo.create(
      { "a.txt": "start\n" },
      lastingTempDir("devd-ship-", () => {}),
    );
    await repo.commit({ "a.txt": "card\n" }, "Change a.txt on the card");
    const head = await repo.git(["rev-parse", "HEAD"]);
    const base = await repo.git(["rev-parse", "HEAD~1"]);
    const moved = await repo.moveMain("a.txt", "main\n");
    await repo.git(["fetch", "-q", "origin"]);
    // The listing uses up the call's deadline, as a slow one would.
    const clock = new FakeClock();
    const timeouts: Record<string, number> = {};
    // The git children run through the exec helper, on the real clock, so their timeouts
    // really count; the fake clock moves only the ship call's deadline.
    const real: GitRunner = async (req) => {
      const out = await exec({
        cmd: "git",
        args: [...req.args],
        purpose: "test: rebase conflict git",
        timeoutMs: req.timeoutMs,
        cwd: req.cwd,
        env: repo.env(),
      });
      if (out.timedOut) return err(`git ${req.args[0] ?? ""} timed out`);
      return ok({ exitCode: out.exitCode, stdout: out.stdout, stderr: out.stderr });
    };
    const runner: GitRunner = async (req) => {
      timeouts[req.args[0] ?? ""] = req.timeoutMs;
      if (!req.args.includes("--diff-filter=U")) return real(req);
      clock.advance(60_000);
      return err("the listing timed out");
    };
    const git = await ShipGit.open(repo.dir, runner, clockDeadline(clock, 30_000));
    if (!git.ok) throw new Error(git.error.detail);
    const res = await git.value.rebase(moved, base);
    expect(res).toEqual(ok({ clean: false, files: [] }));
    expect(timeouts.rebase).toBeGreaterThan(0);
    expect(await repo.git(["rev-parse", "HEAD"])).toBe(head);
    expect(noRebaseInProgress(repo)).toBe(true);
  });
});
