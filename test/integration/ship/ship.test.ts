import { Database } from "bun:sqlite";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { CardId } from "../../../src/core/ids.ts";
import { err, ok } from "../../../src/core/result.ts";
import type { CardRow } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { SHIP_DEADLINE_MS } from "../../../src/ship/ship.ts";
import { type GitRunnerFactory, gitRunner } from "../../../src/vcs/git.ts";
import { budget } from "../../helpers/budget.ts";
import { inClone } from "../../helpers/clone-config.ts";
import { FakeCodeHost } from "../../helpers/fake-code-host.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import {
  CARD_BRANCH,
  ShipRepo,
  storeReview,
  storeVerify,
  withStore,
} from "../../helpers/ship-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

// The tests run at once, each in its own repo (a dir kept until the file ends, since the
// end of one test removes the plain temp dirs of all of them).
// The worst test: 15 git children of the test itself (commits, keys, amends, moves of
// main) and 12 ship calls (a --follow runs several), each cut by the ship deadline.
setDefaultTimeout(budget({ git: 15, calls: 12, callMs: SHIP_DEADLINE_MS }));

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

const GREET = "export const greet = (name: string) => 'hello, ' + name;\n";
const TITLE = "Greet the user";
const GOAL = "The app greets the user by name.";
const PASS_REPLY = { message: JSON.stringify({ verdict: "PASS", findings: [] }), usage: null };

async function setup(
  repoConfig: Record<string, unknown> = {},
  startFiles: Readonly<Record<string, string>> = {},
) {
  const repo = await ShipRepo.create(
    startFiles,
    lastingTempDir("devd-ship-", () => {}),
  );
  repo.config(repoConfig);
  await repo.commit({ "src/greet.ts": GREET }, "Add the greeting\n\nThe app greets by name.");
  mkdirSync(join(repo.home, ".devd"), { recursive: true });
  writeFileSync(join(repo.home, ".devd", "config.json"), JSON.stringify(inClone(config, repo.dir)));
  const tracker = new FakeTracker(STATES);
  tracker.put("A-1", "In Progress", TITLE, GOAL);
  const { factory } = fakeFactory({ one: tracker });
  const clock = new SupervisedClock(10_000);
  const host = new FakeCodeHost(repo.remote, clock);
  const reviewer = new FakeReviewer(() => ok(PASS_REPLY));
  const dbPath = join(repo.home, ".devd", "devd.db");
  let git: GitRunnerFactory = gitRunner;
  async function cli(argv: readonly string[], cwd = repo.dir) {
    let out = "";
    let errText = "";
    const deps: CliDeps = {
      clock,
      env: { ...repo.env(), DEVD_TEST_KEY_ONE: "sentinel-value-one" },
      cwd,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        errText += t;
      },
      which: () => null,
      tracker: factory,
      reviewer: reviewer.factory(),
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("these tests never start a session");
      },
      git: (d) => git(d),
      codeHost: host.factory(),
      readStdin: async () => "",
    };
    const code = await main(argv, deps);
    return { code, out: out.trim(), err: errText };
  }
  const ship = () => cli(["ship", "A-1", "--project", "p1"]);
  /** Stores a PASS verify and a PASS review for HEAD's current key. */
  async function pass() {
    const key = await repo.key();
    withStore(dbPath, (s) => {
      storeVerify(s, "A-1", key, true);
      storeReview(s, "A-1", key, "PASS");
    });
  }
  const state = () => tracker.cards.get("A-1")?.state.name;
  const cardRow = () =>
    withStore(dbPath, (s) => s.listCards().find((c) => c.card_id === "A-1") ?? null);
  const subjects = async () =>
    (await repo.git(["log", "--format=%s", "refs/remotes/origin/main..HEAD"]))
      .split("\n")
      .filter((l) => l !== "");
  return {
    repo,
    tracker,
    clock,
    host,
    reviewer,
    dbPath,
    cli,
    ship,
    useGit: (g: GitRunnerFactory) => {
      git = g;
    },
    pass,
    state,
    cardRow,
    subjects,
  };
}

/** The task's persisted assignment, independent of the command's current directory. */
function assignRepository(t: Awaited<ReturnType<typeof setup>>, repository: string) {
  writeFileSync(
    join(t.repo.home, ".devd", "config.json"),
    JSON.stringify({
      ...config,
      projects: {
        p1: {
          repo: t.repo.dir,
          connection: "one",
          repos: {
            anchor: { path: t.repo.dir },
            production: { path: repository },
          },
        },
      },
    }),
  );
  withStore(t.dbPath, (store) =>
    store.insertSession({
      session_id: "23542354-2354-4354-8354-235423542354",
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p1",
      machine: "hq",
      runtime: "fake",
      handle: "selected",
      cwd: repository,
      status: "running",
      started_at: t.clock.now(),
      repo_key: "production",
    }),
  );
  withStore(t.dbPath, (store) =>
    store.recordSessionExit("23542354-2354-4354-8354-235423542354", "stop"),
  );
}

test("a recorded named repository never ships a same-card branch from another repository", async () => {
  const t = await setup();
  const selected = await setup({}, { "selected-only.txt": "production\n" });
  assignRepository(t, selected.repo.dir);
  await t.pass();
  const before = await t.repo.git(["ls-remote", "origin", "refs/heads/main"]);
  const result = await t.ship();
  expect(result.code).toBe(1);
  expect(result.out).toContain("does not belong to the task's selected repository");
  expect(await t.repo.git(["ls-remote", "origin", "refs/heads/main"])).toBe(before);
  expect(t.state()).toBe("In Progress");
});

test("a named repository permits shipping from its inherited linked worktree", async () => {
  const t = await setup();
  const inherited = join(t.repo.home, "inherited-task");
  await t.repo.git(["worktree", "add", "-b", "inherited-task", inherited, "HEAD"]);
  assignRepository(t, t.repo.dir);
  await t.pass();
  const result = await t.cli(["ship", "A-1", "--project", "p1"], inherited);
  expect(result.code).toBe(0);
  expect(result.out).toBe("merged");
  expect(t.cardRow()?.repo).toBe(t.repo.dir);
  expect(t.state()).toBe("In Review");
});

test("a configured ship timeout permits a slow push without bypassing gates", async () => {
  for (const seconds of [undefined, "2700"]) {
    const t = await setup();
    const flags = seconds === undefined ? [] : ["--timeout", seconds];
    const missing = await t.cli(["ship", "A-1", "--project", "p1", ...flags]);
    expect(missing.code).toBe(1);
    expect(missing.out).toContain("verify");
    await t.pass();
    let pushBudget = 0;
    t.useGit((deps) => {
      const real = gitRunner(deps);
      return async (req) => {
        if (req.args[0] === "push") {
          pushBudget = req.timeoutMs;
          if (pushBudget < 95_000) return err("git push timed out");
          t.clock.advance(95_000);
        }
        return real(req);
      };
    });
    const result = await t.cli(["ship", "A-1", "--project", "p1", ...flags]);
    expect(pushBudget).toBe(seconds === undefined ? 90_000 : 2_700_000);
    expect(result.code).toBe(seconds === undefined ? 1 : 0);
    expect(result.out).toContain(seconds === undefined ? "timed out" : "merged");
  }
});

test("ship refuses invalid timeout settings before accessing the repository", async () => {
  const t = await setup();
  for (const value of ["0", "-1", "1.5", "abc", "3601"]) {
    const result = await t.cli(["ship", "A-1", "--timeout", value]);
    expect(result.code).toBe(2);
    expect(result.err).toContain("timeout");
  }
});

describe("devd ship: the gate", () => {
  test.concurrent("a missing, FAIL or mismatched-key verify or review result refuses", async () => {
    const t = await setup();
    const key = await t.repo.key();
    const other = "0".repeat(40);
    const cases: {
      name: string;
      verify: [typeof key, boolean] | null;
      review: [typeof key, "PASS" | "FAIL"] | null;
      expect: string;
    }[] = [
      { name: "nothing stored", verify: null, review: null, expect: "verify" },
      { name: "verify FAIL", verify: [key, false], review: [key, "PASS"], expect: "verify" },
      {
        name: "verify other base",
        verify: [{ ...key, base: other }, true],
        review: [key, "PASS"],
        expect: "verify",
      },
      {
        name: "verify other tree",
        verify: [{ ...key, tree: other }, true],
        review: [key, "PASS"],
        expect: "verify",
      },
      { name: "review missing", verify: [key, true], review: null, expect: "review" },
      { name: "review FAIL", verify: [key, true], review: [key, "FAIL"], expect: "review" },
      {
        name: "review other base",
        verify: [key, true],
        review: [{ ...key, base: other }, "PASS"],
        expect: "review",
      },
      {
        name: "review other tree",
        verify: [key, true],
        review: [{ ...key, tree: other }, "PASS"],
        expect: "review",
      },
    ];
    for (const c of cases) {
      const db = join(t.repo.home, `${c.name.replaceAll(" ", "-")}.db`);
      withStore(db, (s) => {
        if (c.verify !== null) storeVerify(s, "A-1", c.verify[0], c.verify[1]);
        if (c.review !== null) storeReview(s, "A-1", c.review[0], c.review[1]);
      });
      writeFileSync(
        join(t.repo.home, ".devd", "config.json"),
        JSON.stringify(inClone({ ...config, db_path: db }, t.repo.dir)),
      );
      const res = await t.ship();
      expect({ name: c.name, code: res.code }).toEqual({ name: c.name, code: 1 });
      expect(res.out).toStartWith(`refused no-${c.expect}-pass`);
      const next = expectRefusalLine(res.out, `no-${c.expect}-pass`).next;
      if (c.expect === "verify") {
        expect(next).toContain("devd verify");
        expect(next).toContain("devd ship A-1");
      } else {
        expect(next).toContain("devd review --card A-1");
      }
    }
    expect(t.host.calls.filter((c) => c.op !== "findPr")).toEqual([]);
    expect(await t.repo.remoteRef(`refs/heads/${CARD_BRANCH}`)).toBe("");
  });

  test.concurrent("a staged or an unstaged change refuses", async () => {
    const t = await setup();
    await t.pass();
    t.repo.write("src/greet.ts", `${GREET}// more\n`);
    const unstaged = await t.ship();
    expect(unstaged.out).toStartWith("refused dirty-worktree");
    expect(expectRefusalLine(unstaged.out, "dirty-worktree").next).toContain("devd ship A-1");
    expect(unstaged.out).toContain("src/greet.ts");
    await t.repo.git(["add", "src/greet.ts"]);
    const staged = await t.ship();
    expect(staged.out).toStartWith("refused dirty-worktree");
    expect(t.host.count("openPr")).toBe(0);
  });

  test.concurrent("the squash gives one commit with a real subject and keeps eligibility", async () => {
    const t = await setup({ ship_checks: ["build"] });
    await t.repo.commit({ "src/name.ts": "export const name = 'x';\n" }, "fixup! Add the greeting");
    await t.repo.commit({ "src/name.ts": "export const name = 'y';\n" }, "wip");
    const before = await t.repo.key();
    await t.pass();
    const first = await t.ship();
    expect(first.out).toBe("pr-open");
    expect(await t.subjects()).toEqual(["Add the greeting"]);
    expect(await t.repo.git(["log", "-1", "--format=%b"])).toBe("The app greets by name.");
    expect(await t.repo.key()).toEqual(before);
    expect(await t.repo.remoteRef(`refs/heads/${CARD_BRANCH}`)).toBe(
      await t.repo.git(["rev-parse", "HEAD"]),
    );
    const again = await t.ship();
    expect(again.out).toBe("ci-pending");
  });

  test.concurrent("a squash with no real subject line refuses", async () => {
    const t = await setup();
    await t.repo.git(["commit", "-q", "--amend", "-m", "fixup! something"]);
    await t.pass();
    const res = await t.ship();
    expect(res.out).toStartWith("refused no-subject");
    expect(expectRefusalLine(res.out, "no-subject").next).toContain("devd ship A-1");
  });

  test.concurrent("a card of one repo whose branch has no commit refuses empty", async () => {
    const t = await setup();
    await t.repo.git(["reset", "-q", "--hard", "refs/remotes/origin/main"]);
    const main = await t.repo.remoteRef("refs/heads/main");
    await t.pass();
    const res = await t.ship();
    expect(res.out).toStartWith("refused empty: the branch has no commit to ship");
    expect(await t.repo.remoteRef("refs/heads/main")).toBe(main);
    expect((await t.cardRow())?.merge_time ?? null).toBeNull();
  });
});

/** The first line must be a whole refusal: the code, the detail, what is valid and the next call. */
function expectRefusalLine(out: string, code: string): { next: string } {
  const line = out.split("\n")[0] ?? "";
  expect(line).toMatch(new RegExp(`^refused ${code}: .+\\. Valid: .+\\. Next: .+$`));
  return { next: /\. Next: (.+)$/.exec(line)?.[1] ?? "" };
}

async function amend(t: Awaited<ReturnType<typeof setup>>, message: string) {
  await t.repo.git(["commit", "-q", "--amend", "-m", message]);
}

/** The message of the card branch's tip, which ship squashes in place. */
function landedMessage(t: Awaited<ReturnType<typeof setup>>): Promise<string> {
  return t.repo.git(["log", "-1", "--format=%B"]);
}

const TRAILERS = "Co-Authored-By: Claude <x>\nClaude-Session: u";

describe("devd ship: attribution lines in the squash message", () => {
  test.concurrent("a branch of several commits is squashed without the lines, and without a trailing blank line", async () => {
    const t = await setup();
    await amend(t, `Add the greeting\n\nThe app greets by name.\n\n${TRAILERS}`);
    await t.repo.commit({ "src/wave.ts": "export const wave = 1;\n" }, "Add the wave\n\nIt waves.");
    await t.pass();
    expect((await t.ship()).out).toBe("merged");
    const text = await landedMessage(t);
    expect(text.split("\n")).toEqual(["Add the greeting", "", "The app greets by name."]);
    expect(await t.subjects()).toEqual(["Add the greeting"]);
  });

  test.concurrent("the other attribution lines go too: Assisted-By, Generated-By, Generated with and the robot", async () => {
    const t = await setup();
    await amend(
      t,
      "Add the greeting\n\nThe app greets by name.\nAssisted-By: a\nGenerated-By: b\nGenerated with a tool\n🤖 made by a robot\n",
    );
    await t.pass();
    expect((await t.ship()).out).toBe("merged");
    const text = await landedMessage(t);
    expect(text.split("\n")).toEqual(["Add the greeting", "", "The app greets by name."]);
  });

  test.concurrent("a message that is only attribution lines is refused as no-subject", async () => {
    const t = await setup();
    await amend(t, TRAILERS);
    await t.pass();
    expect((await t.ship()).out).toStartWith("refused no-subject");
  });

  test.concurrent("a single commit with the lines is rewritten: the lines go and the sha changes", async () => {
    const t = await setup();
    await amend(t, `Add the greeting\n\nThe app greets by name.\n\n${TRAILERS}`);
    const before = await t.repo.git(["rev-parse", "HEAD"]);
    await t.pass();
    expect((await t.ship()).out).toBe("merged");
    const after = await t.repo.git(["rev-parse", "HEAD"]);
    expect(after).not.toBe(before);
    expect(await landedMessage(t)).toBe("Add the greeting\n\nThe app greets by name.");
  });

  test.concurrent("a clean single commit keeps its sha", async () => {
    const t = await setup();
    const before = await t.repo.git(["rev-parse", "HEAD"]);
    await t.pass();
    expect((await t.ship()).out).toBe("merged");
    expect(await t.repo.git(["rev-parse", "HEAD"])).toBe(before);
  });
});

describe("devd ship: private references", () => {
  test.concurrent("a body line with a local path is refused, and names the line", async () => {
    const t = await setup();
    await amend(
      t,
      "Add the greeting\n\nThe app greets by name.\n\nThe output is in /home/someone/out.txt.",
    );
    await t.pass();
    const res = await t.ship();
    expect(res.code).toBe(1);
    expect(res.out).toStartWith("refused private-reference");
    expect(expectRefusalLine(res.out, "private-reference").next).toContain("devd ship A-1");
    expect(res.out).toContain("commit message line 5");
    expect(res.out).toContain("The output is in /home/someone/out.txt.");
    expect(t.host.count("openPr")).toBe(0);
  });

  test.concurrent("a body line that names a model and a reviewer as its subject ships", async () => {
    const t = await setup();
    await amend(
      t,
      "Add the greeting\n\nReal run, Vertex gemini-2.5-flash only: both cases pass.\nThe spec reviewer reads the greeting.",
    );
    await t.pass();
    expect((await t.ship()).out).toBe("merged");
  });

  test.concurrent("a body line naming a tracker id of the team is still refused", async () => {
    const t = await setup();
    await amend(t, "Add the greeting\n\nFollow-up of A-7.\n\nCo-Authored-By: Claude <x>");
    await t.pass();
    const res = await t.ship();
    expect(res.out).toStartWith("refused private-reference");
    expect(res.out).toContain("commit message line 3: Follow-up of A-7.");
  });

  test.concurrent("card text that the commit does not publish never refuses a ship", async () => {
    const t = await setup({ ship_mode: "direct" });
    t.tracker.put(
      "A-1",
      "In Progress",
      "Fix a local data-directory path handling",
      `${GOAL}\nRead the files under ~/.devd/ and Follow-up of A-7.`,
    );
    await t.pass();
    const res = await t.ship();
    expect(res.out).not.toStartWith("refused private-reference");
    expect(res.out).toBe("merged");
  });

  test.concurrent("the same local path in the commit message is still refused, naming its line", async () => {
    const t = await setup({ ship_mode: "direct" });
    await amend(
      t,
      "Fix a local data-directory path handling\n\nRead the files under ~/.devd/ now.",
    );
    await t.pass();
    const res = await t.ship();
    expect(res.out).toStartWith("refused private-reference");
    expect(res.out).toContain("commit message line 3: Read the files under ~/.devd/ now.");
  });

  test.concurrent("a private reference in the PR body refuses and names the line", async () => {
    // The PR body is scanned as well as the commit message.
    const t = await setup({ ship_checks: ["build"] });
    await t.pass();
    expect((await t.ship()).out).toBe("pr-open");
    t.host.pr().body = "The app greets by name.\n\nThe proof is in ~/.devd/proof.txt.";
    await t.host.setCheck("build", "success");
    const res = await t.ship();
    expect(res.out).toStartWith("refused private-reference");
    expect(res.out).toContain("PR body line 3: The proof is in ~/.devd/proof.txt.");
    expect(t.host.count("merge")).toBe(0);
  });
});

describe("devd ship: the repo config of a card worktree", () => {
  test.concurrent("a worktree with no config reads the primary checkout's, and a copy in the worktree has no effect", async () => {
    const t = await setup();
    const wt = join(t.repo.dir, ".devd", "worktrees", "A-1");
    await t.repo.git(["worktree", "add", "-q", wt, "-b", "other"]);
    expect(existsSync(join(wt, ".devd", "config.json"))).toBe(false);
    // The config loads, so the call goes on to the gate, which has no result yet.
    const res = await t.cli(["ship", "A-1", "--project", "p1"], wt);
    expect(res.out).toStartWith("refused no-verify-pass");

    // A broken copy in the worktree is not read.
    mkdirSync(join(wt, ".devd"), { recursive: true });
    writeFileSync(join(wt, ".devd", "config.json"), "{}");
    const own = await t.cli(["ship", "A-1", "--project", "p1"], wt);
    expect(own.out).toStartWith("refused no-verify-pass");
  });
});

describe("devd ship: the config of the primary checkout rules a card worktree", () => {
  test.concurrent("ship_mode and ship_checks come from the primary checkout, not from a copy", async () => {
    const t = await setup({ ship_mode: "pr", ship_checks: ["build"] });
    await t.pass();
    // The card branch moves to a worktree whose copy asks for a direct merge and no named check.
    await t.repo.git(["checkout", "-q", "main"]);
    const wt = join(t.repo.dir, ".devd", "worktrees", "A-1");
    await t.repo.git(["worktree", "add", "-q", wt, CARD_BRANCH]);
    mkdirSync(join(wt, ".devd"), { recursive: true });
    const copy = { ...JSON.parse(readFileSync(join(t.repo.dir, ".devd", "config.json"), "utf8")) };
    writeFileSync(
      join(wt, ".devd", "config.json"),
      JSON.stringify({ ...copy, ship_mode: "direct", ship_checks: [] }),
    );
    const ship = () => t.cli(["ship", "A-1", "--project", "p1"], wt);
    // A direct merge would end in "merged"; the pull request mode opens a PR.
    expect((await ship()).out).toBe("pr-open");
    // Only the named check counts: a failing check of another name does not hold the merge.
    await t.host.setCheck("build", "success");
    await t.host.setCheck("lint", "failure");
    expect((await ship()).out).toBe("merged");
    expect(t.host.count("merge")).toBe(1);
  });
});

describe("devd ship: rebase", () => {
  test.concurrent("a moved default branch returns rebased; after re-verify and re-review the card ships, and no verdict is deleted", async () => {
    const t = await setup();
    await t.pass();
    const newMain = await t.repo.moveMain();
    const verdictsBefore = withStore(t.dbPath, (s) => s.reviewBudget("A-1"));

    const res = await t.ship();
    expect(res.out).toBe("rebased");
    expect(t.state()).toBe("In Progress");
    expect(await t.repo.git(["rev-parse", "HEAD~1"])).toBe(newMain);
    expect(await t.subjects()).toEqual(["Add the greeting"]);
    expect(t.host.count("openPr")).toBe(0);
    withStore(t.dbPath, (s) => {
      expect(s.listVerifications()).toHaveLength(1);
      expect(s.reviewBudget("A-1")).toMatchObject({
        rounds_used: verdictsBefore.rounds_used,
        no_verdict_attempts: verdictsBefore.no_verdict_attempts,
        cap_raised_at: verdictsBefore.cap_raised_at,
      });
      expect(s.reviewBudget("A-1").rebased_at).not.toBeNull();
    });

    // The old results no longer match the key.
    expect((await t.ship()).out).toStartWith("refused no-verify-pass");

    const check = join(t.repo.home, "check.json");
    writeFileSync(check, JSON.stringify({ no_behaviour: "adds a greeting module only" }));
    const verified = await t.cli(["verify", "--card", "A-1", "--check", check]);
    expect(verified.code).toBe(0);
    // The full run belongs to the exact tree: the earlier one does not carry over.
    expect((await t.ship()).out).toStartWith("refused no-full-pass");
    expect((await t.cli(["verify", "--full", "--card", "A-1"])).code).toBe(0);

    // The card's patch did not move, so the PASS review carried over.
    expect((await t.ship()).out).toBe("merged");
    expect(t.reviewer.prompts).toHaveLength(0);
    expect(t.state()).toBe("In Review");
    withStore(t.dbPath, (s) => {
      // The fake host reports the old main tip as the merge commit, so its tree has no full
      // pass and ship stores one more: the full verification of that main.
      expect(s.listVerifications()).toHaveLength(3);
      expect(s.reviewBudget("A-1")).toMatchObject({ rounds_used: 1, rebase_rounds_used: 0 });
    });
  });

  test.concurrent("a carried review: ship still asks for a verify, never a review", async () => {
    const t = await setup();
    await t.pass();
    const before = await t.repo.key();
    await t.repo.moveMain();
    expect((await t.ship()).out).toBe("rebased");
    const key = await t.repo.key();
    withStore(t.dbPath, (s) => {
      expect(s.reviewPassed("A-1", key.base, key.tree)).toBe(true);
      expect(s.latestReviewVerdict("A-1", key.base, key.tree)?.carried_from_tree).toBe(before.tree);
      expect(s.reviewBudget("A-1")).toMatchObject({ rounds_used: 1, rebase_rounds_used: 0 });
    });
    const second = await t.ship();
    expect(second.out).toStartWith("refused no-verify-pass");
    withStore(t.dbPath, (s) => storeVerify(s, "A-1", key, true));
    // The last step reaches merged with no review call, so the budget stays as it was.
    expect((await t.ship()).out).toBe("merged");
    expect(t.reviewer.prompts).toHaveLength(0);
    withStore(t.dbPath, (s) => {
      expect(s.listEvents().filter((e) => e.kind === "review.call")).toHaveLength(0);
      expect(s.reviewBudget("A-1")).toMatchObject({ rounds_used: 1, rebase_rounds_used: 0 });
    });
  });

  test.concurrent("a rebase that changes the card's patch carries nothing: ship refuses no-review-pass until a PASS review", async () => {
    const lib =
      "export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\n";
    const t = await setup({}, { "src/lib.ts": lib });
    await t.repo.commit({ "src/lib.ts": lib.replace("b = 2", "b = 20") }, "Change b");
    await t.pass();
    const before = await t.repo.key();
    // Main renames the file the card edits: git follows the rename, so the diff paths differ.
    const { other } = t.repo;
    await t.repo.gitIn(other, ["checkout", "-q", "main"]);
    await t.repo.gitIn(other, ["pull", "-q", "--ff-only", "origin", "main"]);
    await t.repo.gitIn(other, ["mv", "src/lib.ts", "src/library.ts"]);
    await t.repo.gitIn(other, ["commit", "-q", "-m", "Rename lib"]);
    await t.repo.gitIn(other, ["push", "-q", "origin", "main"]);

    expect((await t.ship()).out).toBe("rebased");
    expect(await t.repo.git(["show", "HEAD:src/library.ts"])).toContain("b = 20");
    const key = await t.repo.key();
    expect(key.tree).not.toBe(before.tree);
    withStore(t.dbPath, (s) => {
      expect(s.reviewPassed("A-1", key.base, key.tree)).toBe(false);
      expect(s.latestReviewVerdict("A-1", key.base, key.tree)).toBeNull();
      expect(s.latestReviewVerdictForCard("A-1")?.carried_from_tree).toBeNull();
    });

    withStore(t.dbPath, (s) => storeVerify(s, "A-1", key, true));
    expect((await t.ship()).out).toStartWith("refused no-review-pass");
    expect(t.host.count("merge")).toBe(0);

    // A PASS review of the rebased key counts as a rebase-review round.
    const reviewed = await t.cli(["review", "--card", "A-1", "--project", "p1"]);
    expect(reviewed.code).toBe(0);
    expect((await t.ship()).out).toBe("merged");
    expect(t.reviewer.prompts).toHaveLength(1);
    withStore(t.dbPath, (s) => {
      expect(s.reviewBudget("A-1")).toMatchObject({ rounds_used: 1, rebase_rounds_used: 1 });
    });
  });

  test.concurrent("a latest verdict that is a FAIL at the rebase has nothing to carry: ship refuses no-review-pass", async () => {
    const t = await setup();
    await t.pass();
    const old = await t.repo.key();
    // A FAIL lands after ship passed its gate and before the rebase, so ship holds a PASS gate
    // result while the latest verdict for the old key is a FAIL.
    t.useGit((deps) => {
      const real = gitRunner(deps);
      return async (req) => {
        if (req.args[0] === "rebase")
          withStore(t.dbPath, (s) => storeReview(s, "A-1", old, "FAIL"));
        return real(req);
      };
    });
    await t.repo.moveMain();
    expect((await t.ship()).out).toBe("rebased");
    const key = await t.repo.key();
    expect(key.tree).not.toBe(old.tree);
    withStore(t.dbPath, (s) => {
      expect(s.reviewPassed("A-1", key.base, key.tree)).toBe(false);
      expect(s.latestReviewVerdict("A-1", key.base, key.tree)).toBeNull();
      expect(s.latestReviewVerdictForCard("A-1")).toMatchObject({
        verdict: "FAIL",
        carried_from_tree: null,
      });
      storeVerify(s, "A-1", key, true);
    });
    expect((await t.ship()).out).toStartWith("refused no-review-pass");
    expect(t.host.count("merge")).toBe(0);
  });

  test.concurrent("a patch the upstream already holds is dropped by the rebase and carries nothing", async () => {
    const t = await setup();
    const file = "export const dup = 1;\n";
    await t.repo.commit({ "src/dup.ts": file }, "Add dup");
    await t.pass();
    // Upstream gets the whole card patch (greet.ts and dup.ts), so the rebase drops it.
    const { other } = t.repo;
    await t.repo.gitIn(other, ["checkout", "-q", "main"]);
    await t.repo.gitIn(other, ["pull", "-q", "--ff-only", "origin", "main"]);
    await t.repo.commit({ "src/greet.ts": GREET, "src/dup.ts": file }, "Land the card", other);
    await t.repo.gitIn(other, ["push", "-q", "origin", "main"]);
    const res = await t.ship();
    expect(res.out).toBe("rebased");
    expect(await t.repo.git(["rev-parse", "HEAD"])).toBe(await t.repo.remoteRef("refs/heads/main"));
    const key = await t.repo.key();
    withStore(t.dbPath, (s) => {
      expect(s.reviewBudget("A-1").rebased_at).not.toBeNull();
      expect(s.reviewPassed("A-1", key.base, key.tree)).toBe(false);
      expect(s.latestReviewVerdictForCard("A-1")?.carried_from_tree).toBeNull();
    });
  });

  test.concurrent("a timeout in the post-rebase patch id refuses, keeps the mark and carries nothing", async () => {
    const t = await setup();
    await t.pass();
    await t.repo.moveMain();
    let diffs = 0;
    t.useGit((deps) => {
      const real = gitRunner(deps);
      return async (req) => {
        if (req.args[0] === "diff" && req.args.includes("-U0")) {
          diffs += 1;
          if (diffs === 2) return err("git diff timed out");
        }
        return real(req);
      };
    });
    const res = await t.ship();
    expect(res.out).toStartWith("refused");
    withStore(t.dbPath, (s) => {
      expect(s.reviewBudget("A-1").rebased_at).not.toBeNull();
      expect(s.reviewBudget("A-1").rounds_used).toBe(1);
      expect(s.latestReviewVerdictForCard("A-1")?.carried_from_tree).toBeNull();
    });
  });

  test.concurrent("a rebase conflict refuses and leaves the branch as it was", async () => {
    const t = await setup();
    await t.pass();
    const head = await t.repo.git(["rev-parse", "HEAD"]);
    await t.repo.moveMain("src/greet.ts", "export const greet = () => 'hi';\n");
    const res = await t.ship();
    expect(res.out).toStartWith("refused rebase-conflict");
    expect(await t.repo.git(["rev-parse", "HEAD"])).toBe(head);
    expect(await t.repo.git(["status", "--porcelain"])).toBe("");
  });
});

describe("devd ship: CI across calls", () => {
  test.concurrent("a run longer than 10 minutes completes across calls; missing, pending, failed or stale-head checks never merge", async () => {
    const t = await setup({ ship_checks: ["build", "test"] });
    await t.pass();
    expect((await t.ship()).out).toBe("pr-open");
    expect(t.state()).toBe("In Review");
    const start = t.clock.now();
    const head = await t.repo.git(["rev-parse", "HEAD"]);
    const stale = await t.repo.git(["rev-parse", "HEAD~1"]);

    // Both missing.
    expect((await t.ship()).out).toBe("ci-pending");
    t.clock.advance(3 * 60_000);
    await t.host.setCheck("build", "success");
    await t.host.setCheck("test", "pending");
    expect((await t.ship()).out).toBe("ci-pending");
    t.clock.advance(4 * 60_000);
    // Results on an older head do not count.
    await t.host.setCheck("test", "success", stale);
    expect((await t.ship()).out).toBe("ci-pending");
    expect(t.state()).toBe("In Review");
    t.clock.advance(4 * 60_000);
    await t.host.setCheck("test", "failure");
    const failed = await t.ship();
    expect(failed.out).toStartWith("refused check-failed");
    expect(failed.out).toContain("test");
    expect(t.host.count("merge")).toBe(0);

    // A re-run succeeds on the current head.
    t.clock.advance(60_000);
    await t.host.setCheck("test", "success", head);
    expect((await t.ship()).out).toBe("merged");
    expect(t.clock.now() - start).toBeGreaterThan(10 * 60_000);
    expect(t.host.calls.filter((c) => c.op === "merge")).toEqual([
      { op: "merge", pr: 1, headSha: head },
    ]);
    expect(t.state()).toBe("In Review");
  });

  test.concurrent("an empty ship_checks list reads every check of the commit before it merges", async () => {
    const t = await setup({ ship_checks: [] });
    await t.pass();
    expect((await t.ship()).out).toBe("merged");
    expect(t.host.count("checksAt")).toBe(1);
  });
});

describe("devd ship: a queued merge", () => {
  test.concurrent("a merge that is only queued returns ci-pending in review; merged needs the host's state and merge time", async () => {
    const t = await setup();
    await t.pass();
    t.host.queueMerges = true;
    expect((await t.ship()).out).toBe("ci-pending");
    expect(t.state()).toBe("In Review");
    expect(t.cardRow()?.merge_time ?? null).toBeNull();

    // Merged, but the host has not reported a merge time yet: the clock does not stand in.
    await t.host.landQueued(null);
    t.clock.advance(60_000);
    expect((await t.ship()).out).toBe("ci-pending");
    expect(t.state()).toBe("In Review");
    expect(t.cardRow()?.merge_time ?? null).toBeNull();

    const landedAt = t.clock.now() - 30_000;
    await t.host.landQueued(landedAt);
    expect((await t.ship()).out).toBe("merged");
    expect(t.state()).toBe("In Review");
    expect(t.cardRow()?.merge_time).toBe(landedAt);
  });
});

describe("devd ship: the landing of a pull-request merge", () => {
  const C40 = "c".repeat(40);
  const landing = (t: Awaited<ReturnType<typeof setup>>) =>
    withStore(t.dbPath, (s) => s.landingCommit(CardId.parse("A-1")));
  const landingRows = (t: Awaited<ReturnType<typeof setup>>) =>
    new Database(t.dbPath, { readonly: true }).query("SELECT commit_sha FROM ship_landings").all();

  test.concurrent("merged records the host's merge commit, once, across calls", async () => {
    const t = await setup();
    await t.pass();
    t.host.holdMergeCommit(CARD_BRANCH, C40);
    expect((await t.ship()).out).toBe("merged");
    expect(landing(t)).toBe(C40);
    expect((await t.ship()).out).toBe("merged");
    expect(landingRows(t)).toEqual([{ commit_sha: C40 }]);
  });

  test.concurrent("a 64-hex merge commit is recorded", async () => {
    const t = await setup();
    await t.pass();
    t.host.holdMergeCommit(CARD_BRANCH, "d".repeat(64));
    expect((await t.ship()).out).toBe("merged");
    expect(landing(t)).toBe("d".repeat(64));
  });

  const cases: [string, string | null][] = [
    ["not reported yet", null],
    ["not hex", "xyz"],
    ["39 hex", "c".repeat(39)],
    ["upper case", "C".repeat(40)],
  ];
  for (const [name, value] of cases) {
    test.concurrent(`a merge commit that is ${name} waits and lands nothing`, async () => {
      const t = await setup();
      await t.pass();
      t.host.holdMergeCommit(CARD_BRANCH, value);
      expect((await t.ship()).out).toBe("ci-pending");
      expect(t.state()).toBe("In Review");
      expect(landingRows(t)).toEqual([]);
      expect(t.cardRow()?.merge_time ?? null).toBeNull();
      t.host.holdMergeCommit(CARD_BRANCH, C40);
      expect((await t.ship()).out).toBe("merged");
      expect(t.state()).toBe("In Review");
      expect(landingRows(t)).toEqual([{ commit_sha: C40 }]);
    });
  }

  test.concurrent("releasing the hold reports the remote default branch tip", async () => {
    const t = await setup();
    await t.pass();
    t.host.holdMergeCommit(CARD_BRANCH);
    expect((await t.ship()).out).toBe("ci-pending");
    t.host.releaseMergeCommit(CARD_BRANCH);
    expect((await t.ship()).out).toBe("merged");
    expect(landing(t)).toBe(await t.repo.remoteRef("refs/heads/main"));
  });
});

describe("devd ship: ship modes", () => {
  test.concurrent("with no ship mode set, a card merges through a PR and nothing is pushed to the default branch", async () => {
    const t = await setup();
    const mainBefore = await t.repo.remoteRef("refs/heads/main");
    await t.pass();
    expect((await t.ship()).out).toBe("merged");
    expect(t.host.count("openPr")).toBe(1);
    expect(t.host.count("merge")).toBe(1);
    expect(t.host.calls.find((c) => c.op === "openPr")).toEqual({
      op: "openPr",
      branch: CARD_BRANCH,
      base: "main",
    });
    expect(await t.repo.remoteRef("refs/heads/main")).toBe(mainBefore);
    expect(await t.repo.remoteRef(`refs/heads/${CARD_BRANCH}`)).toBe(
      await t.repo.git(["rev-parse", "HEAD"]),
    );
  });

  test.concurrent("a waived finding is listed before the outcome and never reaches the PR or the commits", async () => {
    const t = await setup();
    const key = await t.repo.key();
    const stuck = {
      id: "F2",
      severity: "blocker",
      file: "src/greet.ts",
      line: 1,
      problem: "p",
      fix: "f",
      disposition: "blocking",
    };
    withStore(t.dbPath, (s) => {
      storeVerify(s, "A-1", key, true);
      s.recordReviewVerdict({
        card_id: "A-1",
        base_commit: key.base,
        head_tree: key.tree,
        round: 1,
        verdict: "FAIL",
        findings: JSON.stringify([stuck]),
      });
      const res = s.waiveFinding({
        card: "A-1",
        finding: "F2",
        reason: "the owner ruled on it",
        caller_role: "tl",
        session_id: null,
      });
      expect(res).toMatchObject({ kind: "waived", passed: { head_tree: key.tree } });
    });
    const res = await t.ship();
    expect(res.out).toBe("waived F2 (tl): the owner ruled on it\nmerged");
    const pr = t.host.pr();
    expect(`${pr.title}\n${pr.body}`).not.toContain("waived");
    expect(
      await t.repo.git(["log", "--format=%B", "refs/remotes/origin/main..HEAD"]),
    ).not.toContain("waived");
  });

  test.concurrent("a card with no waiver prints only the outcome", async () => {
    const t = await setup();
    await t.pass();
    expect((await t.ship()).out).toBe("merged");
  });

  test.concurrent("direct: the card lands on main as one commit", async () => {
    const t = await setup({ ship_mode: "direct" });
    await t.repo.commit({ "src/more.ts": "export const more = 1;\n" }, "wip");
    const mainBefore = await t.repo.remoteRef("refs/heads/main");
    await t.pass();
    expect((await t.ship()).out).toBe("merged");
    const mainAfter = await t.repo.remoteRef("refs/heads/main");
    expect(mainAfter).toBe(await t.repo.git(["rev-parse", "HEAD"]));
    expect(await t.repo.gitIn(t.repo.remote, ["rev-list", "--count", `${mainBefore}..main`])).toBe(
      "1",
    );
    expect(await t.repo.gitIn(t.repo.remote, ["log", "-1", "--format=%s", "main"])).toBe(
      "Add the greeting",
    );
    expect(t.host.calls).toEqual([]);
    expect(t.state()).toBe("In Review");
    expect((await t.ship()).out).toBe("merged");
  });

  test.concurrent("a changed PR head refuses the match-head merge", async () => {
    const t = await setup();
    await t.pass();
    t.host.afterOp = async (op) => {
      if (op === "checksAt" || op === "openPr") {
        t.host.afterOp = null;
        await t.repo.pushToCardBranch();
      }
      return null;
    };
    const res = await t.ship();
    expect(res.out).toStartWith("refused");
    expect(t.host.pr().state).toBe("open");
  });
});

describe("devd ship: retries and restarts", () => {
  test.concurrent("a repeat ship does not reopen a card already finished after verification", async () => {
    const t = await setup();
    await t.pass();
    expect((await t.ship()).out).toBe("merged");
    t.tracker.put("A-1", "Done", TITLE, GOAL);
    expect((await t.ship()).out).toBe("merged");
    expect(t.state()).toBe("Done");
  });

  test.concurrent("a lost answer after opening the PR or merging it creates no second PR or merge", async () => {
    const t = await setup({ ship_checks: ["build"] });
    await t.pass();
    t.host.afterOp = async (op) =>
      op === "openPr" ? { kind: "request-failed", detail: "connection reset" } : null;
    expect((await t.ship()).out).toStartWith("refused");
    t.host.afterOp = null;
    expect((await t.ship()).out).toBe("ci-pending");
    expect((await t.ship()).out).toBe("ci-pending");
    expect(t.host.count("openPr")).toBe(1);

    await t.host.setCheck("build", "success");
    t.host.afterOp = async (op) =>
      op === "merge" ? { kind: "request-failed", detail: "connection reset" } : null;
    expect((await t.ship()).out).toStartWith("refused");
    t.host.afterOp = null;
    expect((await t.ship()).out).toBe("merged");
    expect((await t.ship()).out).toBe("merged");
    expect(t.host.count("openPr")).toBe(1);
    expect(t.host.count("merge")).toBe(1);
    expect(t.state()).toBe("In Review");
  });
});

describe("devd ship: the merged row", () => {
  test.concurrent("the row holds the landing time, the exact wall time and the class; repeated calls keep them and the tokens", async () => {
    const t = await setup();
    withStore(t.dbPath, (s) =>
      s.upsertCard({
        card_id: CardId.parse("A-1"),
        repo: "example-handle2/one",
        card_class: null,
        spawn_time: 4_000,
        merge_time: null,
        wall_time_ms: null,
        input_tokens: 10,
        cache_read_tokens: 20,
        cache_creation_tokens: 30,
        output_tokens: 40,
      }),
    );
    await t.pass();
    t.clock.advance(3_600_000);
    const landed = t.clock.now();
    expect((await t.ship()).out).toBe("merged");
    const expected: CardRow = {
      card_id: CardId.parse("A-1"),
      repo: "example-handle2/one",
      card_class: "1-3",
      spawn_time: 4_000,
      merge_time: landed,
      wall_time_ms: landed - 4_000,
      input_tokens: 10,
      cache_read_tokens: 20,
      cache_creation_tokens: 30,
      output_tokens: 40,
    };
    expect(t.cardRow()).toEqual(expected);
    t.clock.advance(60_000);
    expect((await t.ship()).out).toBe("merged");
    expect(t.cardRow()).toEqual(expected);
  });

  test.concurrent("with no spawn time the wall time is null; the class counts the merged diff's files", async () => {
    const t = await setup({ ship_mode: "direct" });
    const files: Record<string, string> = {};
    for (let i = 0; i < 4; i++) files[`src/f${i}.ts`] = `export const f${i} = ${i};\n`;
    await t.repo.commit(files, "Add four modules");
    await t.pass();
    expect((await t.ship()).out).toBe("merged");
    expect(t.cardRow()).toMatchObject({
      card_class: "4-10",
      spawn_time: null,
      merge_time: t.clock.now(),
      wall_time_ms: null,
    });
  });

  test.concurrent("more than ten files is the 11+ class", async () => {
    const t = await setup({ ship_mode: "direct" });
    const files: Record<string, string> = {};
    for (let i = 0; i < 11; i++) files[`src/f${i}.ts`] = `export const f${i} = ${i};\n`;
    await t.repo.commit(files, "Add eleven modules");
    await t.pass();
    expect((await t.ship()).out).toBe("merged");
    expect(t.cardRow()?.card_class).toBe("11+");
  });
});
