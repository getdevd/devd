import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { ok } from "../../../src/core/result.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { SHIP_DEADLINE_MS } from "../../../src/ship/ship.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { budget } from "../../helpers/budget.ts";
import { inClone } from "../../helpers/clone-config.ts";
import { FakeCodeHost } from "../../helpers/fake-code-host.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { CARD_BRANCH, ShipRepo, storeReview, withStore } from "../../helpers/ship-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

// Three verifies, up to six ship calls (30 s each) and a handful of git children.
setDefaultTimeout(budget({ git: 12, calls: 6, callMs: SHIP_DEADLINE_MS }));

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

const GREET = "export const greet = () => 'hi';\n";
const TEST_FILE = "test/greet.test.ts";
const SKIP_CONFIG = {
  review: "skip-if-same-patch",
  tests: "skip",
  lint: "run",
  fix_check: "run",
};

/**
 * A repo whose lint, fix check and test command each leave a line in a log, so the test
 * sees which steps ran. The fix check fails on a checkout without src/greet.ts (the base)
 * and passes with it. Every command is cut at 2 s.
 */
async function rig() {
  const repo = await ShipRepo.create(
    {},
    lastingTempDir("devd-after-rebase-", () => {}),
  );
  const logs = join(repo.home, "logs");
  mkdirSync(logs, { recursive: true });
  const fixCheck = [
    `echo "$PWD" >> ${logs}/fix-ran`,
    "mkdir -p .devd",
    'if [ -f src/greet.ts ]; then F=; else F=\'<failure type="AssertionError" message="x"/>\'; fi',
    `printf '<testsuites><testsuite name="${TEST_FILE}"><testcase name="greets">%s</testcase></testsuite></testsuites>' "$F" > .devd/junit.xml`,
  ].join("; ");
  repo.config({
    lint: ["sh", "-c", `echo ran >> ${logs}/lint-ran`],
    test: ["sh", "-c", `echo ran >> ${logs}/tests-ran`],
    command_timeout_ms: 2000,
    verify: {
      after_clean_rebase: SKIP_CONFIG,
      targeted_cmd: "true {files}",
      test_globs: ["test/**/*.test.ts"],
    },
  });
  await repo.commit(
    { "src/greet.ts": GREET, [TEST_FILE]: "// the check below stands in for this test\n" },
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
        errText += t;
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
  const skipFile = () => readFileSync(join(repo.dir, ".devd", ".verify-result"), "utf8");
  /** Verifies the first head (both stages) and gives it a PASS review between them. */
  async function firstPass() {
    expect((await verify()).code).toBe(0);
    const head = await repo.git(["rev-parse", "HEAD"]);
    const key = await repo.key();
    withStore(dbPath, (s) => storeReview(s, "A-1", key, "PASS"));
    expect((await full()).code).toBe(0);
    return head;
  }
  return { repo, host, verify, full, ship, runs, skipFile, firstPass };
}

// The longest chain in one test is the landing test: 2 verifies of at most 4 commands cut
// at 2 s (14 s: 8 s and 6 s), 3 ship calls cut at 30 s (90 s), and about 10 s of setup and
// git. The sum, 114 s, is below the file's budget_s of 120 and the test timeout. The tests
// run at once, so the file takes as long as its longest test.
setDefaultTimeout(budget({ git: 12, calls: 3, callMs: SHIP_DEADLINE_MS }));

test.concurrent("two clean rebases in a row skip the review, carry the full PASS, and CARRIED_FROM stays the first head", async () => {
  const t = await rig();
  const firstHead = await t.firstPass();
  expect([t.runs("lint-ran"), t.runs("fix-ran"), t.runs("tests-ran")]).toEqual([1, 2, 1]);

  await t.repo.moveMain();
  expect(await t.ship()).toBe("rebased");
  const secondHead = await t.repo.git(["rev-parse", "HEAD"]);
  expect(secondHead).not.toBe(firstHead);
  expect((await t.verify()).code).toBe(0);
  // Lint and the fix check (base and head) ran again; stage 1 never runs the full tests.
  expect([t.runs("lint-ran"), t.runs("fix-ran"), t.runs("tests-ran")]).toEqual([2, 4, 1]);
  // Master and the branch changed no common file: the full PASS carries, no test command runs.
  expect((await t.full()).code).toBe(0);
  expect(t.runs("tests-ran")).toBe(1);
  const lines = t.skipFile().split("\n").filter(Boolean);
  expect(lines).toHaveLength(2);
  expect(lines[0]).toStartWith("skipped review:");
  expect(lines[1]).toStartWith("skipped full:");
  for (const l of lines) expect(l).toEndWith(`CARRIED_FROM=${firstHead}`);

  await t.repo.moveMain("TEAM2.md", "another change\n");
  expect(await t.ship()).toBe("rebased");
  expect((await t.verify()).code).toBe(0);
  expect([t.runs("lint-ran"), t.runs("fix-ran"), t.runs("tests-ran")]).toEqual([3, 6, 1]);
  const again = t.skipFile();
  expect(again).not.toContain(secondHead);
  expect(again.match(new RegExp(`CARRIED_FROM=${firstHead}`, "g"))).toHaveLength(1);
});

test.concurrent("a rebase that conflicts is refused and skips nothing", async () => {
  const t = await rig();
  await t.firstPass();
  await t.repo.moveMain("src/greet.ts", "export const greet = () => 'hello';\n");
  // The rebase conflicts: nothing is carried, nothing is skipped.
  expect(await t.ship()).toStartWith("refused rebase-conflict");
  expect(t.runs("tests-ran")).toBe(1);
});

test.concurrent("after a clean rebase the merge names the PR head", async () => {
  const t = await rig();
  await t.firstPass();
  await t.repo.moveMain();
  expect(await t.ship()).toBe("rebased");
  const head = await t.repo.git(["rev-parse", "HEAD"]);
  expect((await t.verify()).code).toBe(0);
  // The full PASS carries to the rebased tree: master changed no file of the branch.
  expect((await t.full()).code).toBe(0);
  expect(t.runs("tests-ran")).toBe(1);
  let out = "";
  for (let i = 0; i < 2 && out !== "merged"; i++) out = await t.ship();
  expect(out).toBe("merged");
  const prHead = await t.repo.remoteRef(`refs/heads/${CARD_BRANCH}`);
  expect(prHead).toBe(head);
  expect(t.host.calls.find((c) => c.op === "merge")).toMatchObject({
    op: "merge",
    headSha: prHead,
  });
});

test.concurrent("a squashed branch still lands in a repo that may skip steps", async () => {
  const t = await rig();
  await t.repo.commit({ "NOTES.md": "notes\n" }, "Add notes about the greeting");
  const verified = await t.firstPass();
  let out = "";
  for (let i = 0; i < 2 && out !== "merged"; i++) out = await t.ship();
  expect(out).toBe("merged");
  // The squash made a new head; the merge named it.
  const prHead = await t.repo.remoteRef(`refs/heads/${CARD_BRANCH}`);
  expect(prHead).not.toBe(verified);
  expect(t.host.calls.find((c) => c.op === "merge")).toMatchObject({ headSha: prHead });
});
