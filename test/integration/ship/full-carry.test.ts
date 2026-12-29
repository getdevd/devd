import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { err, ok } from "../../../src/core/result.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { SHIP_DEADLINE_MS } from "../../../src/ship/ship.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { type GitText, planFullCarry, readCarryFacts } from "../../../src/verify/carry.ts";
import { budget } from "../../helpers/budget.ts";
import { exec } from "../../helpers/cli.ts";
import { inClone } from "../../helpers/clone-config.ts";
import { childEnv } from "../../helpers/env.ts";
import { FakeCodeHost } from "../../helpers/fake-code-host.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { GIT_MS, GitRepo } from "../../helpers/git-repo.ts";
import { ShipRepo, storeReview, withStore } from "../../helpers/ship-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { lastingTempDir, withoutLiveOutputLine } from "../../helpers/tmp.ts";

const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done" },
];

const hqConfig = {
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

/** Twenty lines: master and the card can change different ones and still rebase clean. */
const LINES = Array.from({ length: 20 }, (_, i) => `line ${i}\n`);
const WITH_FIX = ["fixed\n", ...LINES.slice(1)].join("");
const TEST_FILE = "test/greet.test.ts";
const REVIEW_CARRY = {
  review: "skip-if-same-patch",
  tests: "run",
  lint: "run",
  fix_check: "run",
};

/**
 * A repo whose lint, fix check and test command each leave a line in a log, so the test
 * sees which steps ran. The card changes the first line of src/a.py; the fix check fails on
 * a checkout without that change (the base) and passes with it. Every command is cut at 2 s.
 */
async function rig() {
  const repo = await ShipRepo.create(
    { "src/a.py": LINES.join("") },
    lastingTempDir("devd-after-rebase-", () => {}),
  );
  const logs = join(repo.home, "logs");
  mkdirSync(logs, { recursive: true });
  const fixCheck = [
    `echo "$PWD" >> ${logs}/fix-ran`,
    "mkdir -p .devd",
    'if [ "$(head -n 1 src/a.py)" = fixed ]; then F=; else F=\'<failure type="AssertionError" message="x"/>\'; fi',
    `printf '<testsuites><testsuite name="${TEST_FILE}"><testcase name="greets">%s</testcase></testsuite></testsuites>' "$F" > .devd/junit.xml`,
  ].join("; ");
  repo.config({
    lint: ["sh", "-c", `echo ran >> ${logs}/lint-ran`],
    test: ["sh", "-c", `echo ran >> ${logs}/tests-ran`],
    command_timeout_ms: 2000,
    verify: {
      after_clean_rebase: REVIEW_CARRY,
      targeted_cmd: "true {files}",
      test_globs: ["test/**/*.test.ts"],
    },
  });
  await repo.commit(
    { "src/a.py": WITH_FIX, [TEST_FILE]: "// the check below stands in for this test\n" },
    "Add the greeting\n\nThe app greets.",
  );
  mkdirSync(join(repo.home, ".devd"), { recursive: true });
  writeFileSync(
    join(repo.home, ".devd", "config.json"),
    JSON.stringify(inClone(hqConfig, repo.dir)),
  );
  repo.write(
    ".devd/check.json",
    JSON.stringify({
      fix_check: {
        command: ["sh", "-c", fixCheck],
        test_files: [TEST_FILE],
      },
      targeted_tests: [TEST_FILE],
    }),
  );
  const tracker = new FakeTracker(STATES);
  tracker.put("A-1", "In Progress", "Greet", "The app greets.");
  const { factory } = fakeFactory({ one: tracker });
  const clock = new SupervisedClock(10_000);
  const host = new FakeCodeHost(repo.remote, clock);
  const dbPath = join(repo.home, ".devd", "devd.db");
  const reviewer = new FakeReviewer(() => ok({ message: "{}", usage: null }));
  async function cli(argv: readonly string[]) {
    let out = "";
    let errText = "";
    const deps: CliDeps = {
      clock,
      env: { ...repo.env(), DEVD_TEST_KEY_ONE: "sentinel-value-one" },
      cwd: repo.dir,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        errText += withoutLiveOutputLine(t);
      },
      which: () => null,
      tracker: factory,
      reviewer: reviewer.factory(),
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("this test never starts a session");
      },
      git: (d) => gitRunner(d),
      codeHost: host.factory(),
      readStdin: async () => "",
    };
    const code = await main(argv, deps);
    return { code, out: out.trim(), err: errText.trim() };
  }
  const runs = (name: string) => {
    try {
      return readFileSync(join(logs, name), "utf8").split("\n").filter(Boolean).length;
    } catch {
      return 0;
    }
  };
  const verify = () => cli(["verify", "--card", "A-1", "--check", ".devd/check.json"]);
  const full = () => cli(["verify", "--full", "--card", "A-1"]);
  const ship = async () => (await cli(["ship", "A-1", "--project", "p1"])).out;
  const skipFile = () => {
    try {
      return readFileSync(join(repo.dir, ".devd", ".verify-result"), "utf8");
    } catch {
      return "";
    }
  };
  /** Verifies the first head (both stages) and gives it a PASS review between them. */
  async function firstPass() {
    expect((await verify()).code).toBe(0);
    const head = await repo.git(["rev-parse", "HEAD"]);
    const key = await repo.key();
    withStore(dbPath, (s) => storeReview(s, "A-1", key, "PASS"));
    expect((await full()).code).toBe(0);
    return head;
  }
  /** A PASS review of the current tree. */
  async function review() {
    const key = await repo.key();
    withStore(dbPath, (s) => storeReview(s, "A-1", key, "PASS"));
  }
  return { repo, host, review, verify, full, ship, runs, skipFile, firstPass };
}

// The longest chain in one test: 3 verifies of at most 4 commands cut at 2 s (up to 24 s),
// 1 ship call cut at 30 s, and about 10 s of setup and git. The sum, 64 s, is below the
// file's budget_s of 120 and the test timeout. The tests run at once.
setDefaultTimeout(budget({ git: 12, calls: 1, callMs: SHIP_DEADLINE_MS }));

const OLD_HEAD = /CARRIED_FROM=([0-9a-f]{40})/;
const LAST_LINE_CHANGED = [...LINES.slice(0, 19), "changed by master\n"].join("");

/** The evidence of the real run: printed so the run's output file holds it. */
function show(t: Awaited<ReturnType<typeof rig>>, name: string, record: string) {
  const counters = `lint=${t.runs("lint-ran")} fix=${t.runs("fix-ran")} tests=${t.runs("tests-ran")}`;
  const line =
    t
      .skipFile()
      .split("\n")
      .find((l) => l.startsWith("skipped full:")) ?? "no full line";
  console.log(
    `${name}\nclean-rebase record: ${record}\nresult line: ${line}\ncounters: ${counters}`,
  );
}

test.concurrent("master changes only docs/x.md: the full PASS carries", async () => {
  const t = await rig();
  const firstHead = await t.firstPass();
  expect([t.runs("lint-ran"), t.runs("tests-ran")]).toEqual([1, 1]);
  await t.repo.moveMain("docs/x.md", "notes\n");
  expect(await t.ship()).toBe("rebased");
  const record = readFileSync(join(t.repo.dir, ".devd", "clean-rebase.json"), "utf8");
  expect(JSON.parse(record).to_head).toBe(await t.repo.git(["rev-parse", "HEAD"]));
  expect((await t.verify()).code).toBe(0);
  // Stage 1 ran on the rebased tree.
  expect(t.runs("lint-ran")).toBe(2);
  expect((await t.full()).code).toBe(0);
  show(t, "carried", record.trim());
  // The full test command did not run again, and the line names the first head and both sets.
  expect(t.runs("tests-ran")).toBe(1);
  const line = t
    .skipFile()
    .split("\n")
    .find((l) => l.startsWith("skipped full:"));
  expect(line?.match(OLD_HEAD)?.[1]).toBe(firstHead);
  expect(line).toContain("A (branch): src/a.py, test/greet.test.ts");
  expect(line).toContain("B (master): docs/x.md");
});

test.concurrent("master changes src/a.py too: the full stage runs", async () => {
  const t = await rig();
  await t.firstPass();
  expect(t.runs("tests-ran")).toBe(1);
  await t.repo.moveMain("src/a.py", LAST_LINE_CHANGED);
  expect(await t.ship()).toBe("rebased");
  const record = readFileSync(join(t.repo.dir, ".devd", "clean-rebase.json"), "utf8");
  expect((await t.verify()).code).toBe(0);
  // A shared file also stops the review carry: the rebased tree is reviewed again.
  await t.review();
  expect((await t.full()).code).toBe(0);
  show(t, "not carried", record.trim());
  expect(t.runs("tests-ran")).toBe(2);
  expect(t.skipFile()).not.toContain("skipped full:");
});

/** A GitText over a real repo. */
const realGit =
  (cwd: string): GitText =>
  async (args, stdin) => {
    const res = await exec({
      cmd: "git",
      args: [...args],
      purpose: "test: fixture git",
      timeoutMs: GIT_MS,
      cwd,
      env: childEnv(cwd, {}),
      ...(stdin === undefined ? {} : { stdin }),
    });
    return res.exitCode === 0 ? ok(res.stdout) : err(res.stderr);
  };

describe("the file sets A and B", () => {
  async function repoWithRename() {
    const repo = await GitRepo.create({ "old.txt": "one\ntwo\nthree\nfour\nfive\n" });
    const g = (...args: string[]) => repo.git(args);
    await g("config", "user.email", "t@example.com");
    await g("config", "user.name", "t");
    const base = await g("rev-parse", "HEAD");
    await g("checkout", "-q", "-b", "card");
    repo.write("src/a.py", "x = 1\n");
    await repo.commitAll("card");
    const head = await g("rev-parse", "HEAD");
    await g("checkout", "-q", "main");
    await g("mv", "old.txt", "new.txt");
    await repo.commitAll("master renames");
    const newBase = await g("rev-parse", "HEAD");
    await g("checkout", "-q", "card");
    await g("rebase", "-q", "main");
    return { dir: repo.dir, base, head, newBase, newHead: await g("rev-parse", "HEAD") };
  }

  test("A and B come from the two ranges, and a rename counts both paths", async () => {
    const r = await repoWithRename();
    const earlier = {
      base: r.base,
      head: r.head,
      tree: "T",
      passed: true,
      reviewPassed: true,
      fullPassed: true,
    };
    const facts = await readCarryFacts(
      realGit(r.dir),
      earlier,
      { base: r.newBase, head: r.newHead },
      { from_tree: "T", to_head: r.newHead },
    );
    if (!facts.ok) throw new Error(facts.error);
    expect(facts.value.samePatch).toBe(true);
    expect(facts.value.branchFiles).toEqual(["src/a.py"]);
    expect([...facts.value.baseFiles].sort()).toEqual(["new.txt", "old.txt"]);
    expect(planFullCarry(facts.value)).not.toBeNull();
  });

  test("a failing git range gives no carry", async () => {
    const r = await repoWithRename();
    const earlier = {
      base: r.base,
      head: r.head,
      tree: "T",
      passed: true,
      reviewPassed: true,
      fullPassed: true,
    };
    const facts = await readCarryFacts(
      realGit(r.dir),
      earlier,
      { base: "0".repeat(40), head: r.newHead },
      { from_tree: "T", to_head: r.newHead },
    );
    expect(facts.ok).toBe(false);
  });
});
