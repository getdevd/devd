/**
 * `devd verify` for a card of several repositories: each repo keeps its own results, and the
 * full stage reads the card's one review at the key of all the repos together.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { budget } from "../../helpers/budget.ts";
import { joinRepos, type TestPart, unionKey } from "../../helpers/card-key.ts";
import { exec } from "../../helpers/cli.ts";
import { FIX_COMMAND, SandboxRepo, TEST_FILE } from "../../helpers/sandbox-repo.ts";
import { storeReview } from "../../helpers/ship-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Each command and each git call ends in milliseconds; the deadlines are kill limits that never
// fire. A verify stage runs at most 20 git calls at 2 s and 4 commands at 1 s: 44 s. The longest
// test runs 7 stages and 6 fixture git calls; the sum is past the tier total, which is the cap.
const COMMAND_TIMEOUT_MS = 1_000;
const GIT_TIMEOUT_MS = 2_000;
const STAGE_MS = 20 * GIT_TIMEOUT_MS + 4 * COMMAND_TIMEOUT_MS;
setDefaultTimeout(budget({ git: 6, calls: 7, callMs: STAGE_MS }));
const CARD = "MOX-1";
const ID = CardId.parse(CARD);
const NO_REVIEW = "no PASS code review for this base and tree";

type Stage = "static" | "full";
const STAGES: readonly Stage[] = ["static", "full"];
const BOTH: readonly ("a" | "b")[] = ["a", "b"];

/** Repo `a` with the fix committed, and `b`: a copy, so both have the same base and tree. */
async function setup(keys: readonly ("a" | "b")[]) {
  const a = await SandboxRepo.create();
  // The test command runs the file `mid-run.sh` first, when a test has written one.
  const hook = join(a.home, "mid-run.sh");
  a.config({
    command_timeout_ms: COMMAND_TIMEOUT_MS,
    test: ["sh", "-c", `[ ! -f "${hook}" ] || sh "${hook}"; exec "${process.execPath}" test`],
  });
  await a.commitFix();
  const dirs = { a: a.dir, b: join(tempDir("devd-verify-repos-"), "repo") };
  cpSync(a.dir, dirs.b, { recursive: true });
  const check = a.check({ fix_check: { command: FIX_COMMAND, test_files: [TEST_FILE] } });

  async function git(k: "a" | "b", args: readonly string[]) {
    const res = await exec({
      cmd: "git",
      args: ["-c", "user.name=devd-test", "-c", "user.email=devd-test@example.invalid", ...args],
      purpose: "test: verify of several repos",
      // hygiene-allow real-deadline: a kill limit for a git call that ends at once; it never fires.
      timeoutMs: 10_000,
      cwd: dirs[k],
      env: a.env(),
    });
    if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
    return res.stdout.trim();
  }
  async function part(k: "a" | "b"): Promise<TestPart> {
    return {
      key: k,
      dir: dirs[k],
      base: await git(k, ["merge-base", "HEAD", "main"]),
      tree: await git(k, ["rev-parse", "HEAD^{tree}"]),
    };
  }
  function withStore<T>(fn: (store: Store) => T): T {
    const store = Store.open(join(a.home, ".devd", "devd.db"), new FakeClock(700));
    if (!store.ok) throw new Error(store.error.kind);
    try {
      return fn(store.value);
    } finally {
      store.value.close();
    }
  }
  const parts = await Promise.all(keys.map(part));
  if (parts.length > 0) withStore((s) => joinRepos(s, CARD, parts));

  async function verify(k: "a" | "b", stage: Stage) {
    let text = "";
    const never = (what: string) => () => {
      throw new Error(`devd verify never reaches ${what}`);
    };
    const add = (t: string) => {
      text += t;
    };
    const deps: CliDeps = {
      clock: new SupervisedClock(1_000),
      gitTimeoutMs: GIT_TIMEOUT_MS,
      env: a.env(),
      cwd: dirs[k],
      out: add,
      err: add,
      which: () => null,
      tracker: never("a tracker"),
      reviewer: never("a reviewer"),
      verifyResults: storedVerifyResults,
      runner: never("a session"),
      git: gitRunner,
      codeHost: never("a code host"),
      readStdin: async () => "",
    };
    const args = stage === "static" ? ["--check", check] : ["--full"];
    return { code: await main(["verify", "--card", CARD, ...args], deps), text };
  }
  /** Which of the two stages has a PASS row for the ids of repo `k`, under `repoKey`. */
  async function passed(k: "a" | "b", repoKey: string) {
    const { base, tree } = await part(k);
    return withStore((s) =>
      STAGES.filter((stage) => s.getVerification(ID, base, tree, stage, repoKey)?.passed === true),
    );
  }
  /** Records a PASS review at the key of the whole card, read now. */
  async function reviewed() {
    const key = unionKey([await part("a"), await part("b")]);
    withStore((s) => storeReview(s, CARD, key, "PASS"));
  }
  /** Replaces the stage 1 PASS of repo `k` with a FAIL at the same base and tree. */
  async function failStatic(k: "a" | "b") {
    const { base, tree } = await part(k);
    withStore((s) => {
      const row = s.getVerification(ID, base, tree, "static", k);
      if (row === null) throw new Error(`repo ${k} has no stage 1 result`);
      s.putVerification({ ...row, passed: false }, "static", k);
    });
  }
  /** Makes the next test command commit a new file in repo b before it runs the tests. */
  function changeOtherMidRun() {
    const git = `git -C "${dirs.b}" -c user.name=devd-test -c user.email=devd-test@example.invalid`;
    const lines = [
      `mv "${hook}" "${hook}.ran"`,
      `echo later > "${dirs.b}/NOTE.md"`,
      `${git} add NOTE.md`,
      `${git} commit -q -m later`,
    ];
    writeFileSync(hook, `${lines.join("\n")}\n`);
  }
  return { a, dirs, git, part, verify, passed, reviewed, failStatic, changeOtherMidRun, withStore };
}

describe("devd verify of a card of two repos", () => {
  test("static in both and one review PASS: the full stage runs in each repo, under its key", async () => {
    const t = await setup(["a", "b"]);
    expect((await t.verify("a", "static")).code).toBe(0);
    // Both repos have the same base and tree: the result of a is not a result of b.
    expect(await t.passed("a", "a")).toEqual(["static"]);
    expect(await t.passed("b", "b")).toEqual([]);
    expect(await t.passed("a", "")).toEqual([]);
    const early = await t.verify("b", "full");
    expect(early.code).not.toBe(0);
    expect(early.text).toContain("no PASS stage 1 result");
    expect((await t.verify("b", "static")).code).toBe(0);

    // A review of repo a alone, at its own key, is not the review of the card.
    const own = await t.part("a");
    t.withStore((s) => storeReview(s, CARD, own, "PASS"));
    const unread = await t.verify("a", "full");
    expect(unread.code).not.toBe(0);
    expect(unread.text).toContain(NO_REVIEW);

    await t.reviewed();
    for (const k of BOTH) {
      const full = await t.verify(k, "full");
      expect(full.text).not.toContain("no PASS");
      expect(full.code).toBe(0);
      expect(await t.passed(k, k)).toEqual(["static", "full"]);
    }
    expect(await t.passed("a", "")).toEqual([]);
  });

  test("a commit in the other repo after the review PASS: the full stage is refused, no review", async () => {
    const t = await setup(["a", "b"]);
    expect((await t.verify("a", "static")).code).toBe(0);
    expect((await t.verify("b", "static")).code).toBe(0);
    await t.reviewed();
    await t.git("b", ["commit", "-q", "--allow-empty", "-m", "same tree, later"]);
    // A commit that changes no tree changes no key: the review still holds.
    expect((await t.verify("a", "full")).code).toBe(0);

    writeFileSync(join(t.dirs.b, "NOTE.md"), "a later change\n");
    await t.git("b", ["add", "NOTE.md"]);
    await t.git("b", ["commit", "-q", "-m", "a later change in b"]);
    // The new tree of b has no stage 1 result yet: that is the first step owed.
    const unverified = await t.verify("a", "full");
    expect(unverified.code).not.toBe(0);
    expect(unverified.text).toContain("no PASS stage 1 result for repo b of the card");
    expect((await t.verify("b", "static")).code).toBe(0);
    const res = await t.verify("a", "full");
    expect(res.code).not.toBe(0);
    expect(res.text).toContain(NO_REVIEW);
  });

  test("stage 1 of the other repo fails after the review PASS: the full stage is refused", async () => {
    const t = await setup(["a", "b"]);
    expect((await t.verify("a", "static")).code).toBe(0);
    expect((await t.verify("b", "static")).code).toBe(0);
    await t.reviewed();
    await t.failStatic("b");
    const res = await t.verify("a", "full");
    expect(res.code).not.toBe(0);
    expect(res.text).toContain("no PASS stage 1 result for repo b of the card");
    expect(await t.passed("a", "a")).toEqual(["static"]);
  });

  test("the other repo changes while the full stage runs: no PASS is stored", async () => {
    const t = await setup(["a", "b"]);
    expect((await t.verify("a", "static")).code).toBe(0);
    expect((await t.verify("b", "static")).code).toBe(0);
    await t.reviewed();
    t.changeOtherMidRun();
    const res = await t.verify("a", "full");
    expect(res.code).not.toBe(0);
    expect(res.text).toContain("no PASS stage 1 result for repo b of the card");
    expect(await t.git("b", ["log", "-1", "--format=%s"])).toBe("later");
    expect(await t.passed("a", "a")).toEqual(["static"]);
  });

  test("a repo of the card with no worktree: the full stage is refused", async () => {
    const t = await setup(["a", "b"]);
    expect((await t.verify("a", "static")).code).toBe(0);
    await t.reviewed();
    t.withStore((s) => s.deleteWorktree(CARD, "hq", "b"));
    const res = await t.verify("a", "full");
    expect(res.code).not.toBe(0);
    expect(await t.passed("a", "a")).toEqual(["static"]);
  });
});

describe("devd verify of a card of one repo", () => {
  const memberships: readonly (readonly "a"[])[] = [[], ["a"]];
  for (const keys of memberships) {
    test(`membership of ${keys.length}: the results have no repo key and the review key is the repo's own`, async () => {
      const t = await setup(keys);
      expect((await t.verify("a", "static")).code).toBe(0);
      const before = await t.verify("a", "full");
      expect(before.code).not.toBe(0);
      expect(before.text).toContain(NO_REVIEW);
      const own = await t.part("a");
      t.withStore((s) => storeReview(s, CARD, own, "PASS"));
      expect((await t.verify("a", "full")).code).toBe(0);
      expect(await t.passed("a", "")).toEqual(["static", "full"]);
      expect(await t.passed("a", "a")).toEqual([]);
    });
  }
});
