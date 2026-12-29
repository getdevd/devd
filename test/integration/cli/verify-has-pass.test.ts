import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { ok } from "../../../src/core/result.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeCodeHost } from "../../helpers/fake-code-host.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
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
const TEST_FILE = "test/greet.test.ts";

// The longest chain: one stage 1 verify and one full verify, each at most 4 commands cut at
// 2 s (16 s), 3 has-pass calls of 3 git reads (a few seconds), and about 10 s of setup.
// The sum, 40 s, is below the file's budget_s of 60 and this timeout.
setDefaultTimeout(50_000);

/** A real repo and store, a card with a stage 1 and a full PASS, and the real CLI. */
async function rig() {
  const repo = await ShipRepo.create(
    { "src/a.py": "line 0\n" },
    lastingTempDir("devd-has-pass-", () => {}),
  );
  const fixCheck = [
    "mkdir -p .devd",
    'if [ "$(head -n 1 src/a.py)" = fixed ]; then F=; else F=\'<failure type="AssertionError" message="x"/>\'; fi',
    `printf '<testsuites><testsuite name="${TEST_FILE}"><testcase name="greets">%s</testcase></testsuite></testsuites>' "$F" > .devd/junit.xml`,
  ].join("; ");
  repo.config({
    lint: ["true"],
    test: ["true"],
    command_timeout_ms: 2000,
    verify: { targeted_cmd: "true {files}", test_globs: ["test/**/*.test.ts"] },
  });
  await repo.commit(
    { "src/a.py": "fixed\n", [TEST_FILE]: "// the check below stands in for this test\n" },
    "Add the greeting\n\nThe app greets.",
  );
  mkdirSync(join(repo.home, ".devd"), { recursive: true });
  writeFileSync(join(repo.home, ".devd", "config.json"), JSON.stringify(hqConfig));
  repo.write(
    ".devd/check.json",
    JSON.stringify({
      fix_check: { command: ["sh", "-c", fixCheck], test_files: [TEST_FILE] },
      targeted_tests: [TEST_FILE],
    }),
  );
  const tracker = new FakeTracker(STATES);
  tracker.put("A-1", "In Progress", "Greet", "The app greets.");
  const { factory } = fakeFactory({ one: tracker });
  const clock = new SupervisedClock(10_000);
  const host = new FakeCodeHost(repo.remote, clock);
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
      verifyResults: storedVerifyResults,
      codeHost: host.factory(),
      which: () => null,
      tracker: factory,
      reviewer: reviewer.factory(),
      runner: () => {
        throw new Error("this test never starts a session");
      },
      git: (d) => gitRunner(d),
      readStdin: async () => "",
    };
    const code = await main(argv, deps);
    return { code, out: out.trim(), err: errText.trim() };
  }
  const review = async () => {
    const key = await repo.key();
    withStore(join(repo.home, ".devd", "devd.db"), (s) => storeReview(s, "A-1", key, "PASS"));
  };
  return { cli, review };
}

test("a card with a stored full PASS exits 0 with pass: own; one without exits 1", async () => {
  const t = await rig();
  const none = await t.cli(["verify", "--has-pass", "--card", "A-1"]);
  console.log(`without a PASS: exit ${none.code}: ${none.out}`);
  expect(none.code).toBe(1);
  expect(none.out).toContain("no full verify PASS");
  expect((await t.cli(["verify", "--card", "A-1", "--check", ".devd/check.json"])).code).toBe(0);
  await t.review();
  const f = await t.cli(["verify", "--full", "--card", "A-1"]);
  expect(f.code).toBe(0);
  const own = await t.cli(["verify", "--has-pass", "--card", "A-1"]);
  console.log(`with a PASS: exit ${own.code}: ${own.out}`);
  expect(own.code).toBe(0);
  expect(own.out).toBe("pass: own");
  const other = await t.cli(["verify", "--has-pass", "--card", "A-2"]);
  expect(other.code).not.toBe(0);
});
