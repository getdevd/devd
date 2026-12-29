import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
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
import { lastingTempDir, tempDir, withoutLiveOutputLine } from "../../helpers/tmp.ts";

// The longest chain of one test: a stage 1 verify and two full verifies, each at most 4
// commands cut at 5 s (60 s with the e2e step), and 2 has-pass calls of a few seconds. The
// command deadline is 5 s but each command ends in ms, so the sum counts the two full verifies
// with one e2e step each: 2 x 5 s + 10 s stage 1 + 10 s has-pass + 10 s setup = 40 s, below
// the file's budget_s of 60 and this timeout.
setDefaultTimeout(50_000);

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
/** A fake clock that also moves with the process, so the length of a real step shows in it. */
class MovingClock extends SupervisedClock {
  // hygiene-allow timing: the test reads the measured length of a real 1 s step
  readonly #from = performance.now();
  override now(): number {
    // hygiene-allow timing: the test reads the measured length of a real 1 s step
    return super.now() + Math.floor(performance.now() - this.#from);
  }
}

const TEST_FILE = "test/greet.test.ts";
const MAIN = join(import.meta.dir, "..", "..", "..", "src", "cli", "main.ts");

/** The environment of a CLI child, without the flag a running verify sets for its e2e step. */
function withoutFlag(env: Record<string, string>): Record<string, string> {
  const { DEVD_VERIFY_RUNNING: _flag, ...rest } = env;
  return rest;
}

/** A real repo and store with a card at a stage 1 PASS and a PASS review, and the real CLI. */
async function rig(e2e: "none" | "script") {
  const repo = await ShipRepo.create(
    { "src/a.py": "line 0\n" },
    lastingTempDir("devd-e2e-skip-", () => {}),
  );
  const fixCheck = [
    "mkdir -p .devd",
    'if [ "$(head -n 1 src/a.py)" = fixed ]; then F=; else F=\'<failure type="AssertionError" message="x"/>\'; fi',
    `printf '<testsuites><testsuite name="${TEST_FILE}"><testcase name="greets">%s</testcase></testsuite></testsuites>' "$F" > .devd/junit.xml`,
  ].join("; ");
  const scratch = tempDir("devd-e2e-skip-out-");
  const marker = join(scratch, "marker");
  const seen = join(scratch, "flag");
  const script = join(scratch, "e2e.sh");
  // The real script: it asks `devd verify --has-pass` and skips itself on exit 0.
  writeFileSync(
    script,
    [
      "#!/bin/sh",
      `printf '%s' "$DEVD_VERIFY_RUNNING" > ${seen}`,
      `bun ${MAIN} verify --has-pass --card A-1 >/dev/null 2>&1 && exit 0`,
      `touch ${marker}`,
      "",
    ].join("\n"),
  );
  const sleeping = join(scratch, "sleep.sh");
  // hygiene-allow real-deadline: the 1 s sleep is the step whose duration the test reads
  writeFileSync(sleeping, "#!/bin/sh\nsleep 1\n");
  const e2eCmd = e2e === "script" ? { e2e_cmd: `sh ${script}` } : {};
  repo.config({
    lint: ["true"],
    test: ["true"],
    command_timeout_ms: 5000,
    verify: { targeted_cmd: "true {files}", test_globs: ["test/**/*.test.ts"], ...e2eCmd },
  });
  await repo.commit(
    { "src/a.py": "fixed\n", [TEST_FILE]: "// stands in for the test\n" },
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
  const clock = new MovingClock(10_000);
  const host = new FakeCodeHost(repo.remote, clock);
  const reviewer = new FakeReviewer(() => ok({ message: "{}", usage: null }));
  async function cli(argv: readonly string[], extraEnv: Record<string, string> = {}) {
    let out = "";
    let errText = "";
    const deps: CliDeps = {
      clock,
      env: { ...withoutFlag(repo.env()), DEVD_TEST_KEY_ONE: "sentinel-value-one", ...extraEnv },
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
  return { cli, review, repo, marker, seen, sleeping, script };
}

async function passedStage1(t: Awaited<ReturnType<typeof rig>>) {
  const s1 = await t.cli(["verify", "--card", "A-1", "--check", ".devd/check.json"]);
  expect(s1.code).toBe(0);
  await t.review();
}

test("the e2e step runs although a full PASS is stored for the tree", async () => {
  // Store a full PASS for the tree first, with no e2e command; then set the e2e script.
  const t = await rig("none");
  await passedStage1(t);
  expect((await t.cli(["verify", "--full", "--card", "A-1"])).code).toBe(0);
  const own = await t.cli(["verify", "--has-pass", "--card", "A-1"]);
  expect(own.out).toBe("pass: own");
  t.repo.config({
    lint: ["true"],
    test: ["true"],
    command_timeout_ms: 5000,
    verify: {
      targeted_cmd: "true {files}",
      test_globs: ["test/**/*.test.ts"],
      e2e_cmd: `sh ${t.script}`,
    },
  });
  const again = await t.cli(["verify", "--full", "--card", "A-1"]);
  expect(again.err).not.toContain("refused");
  expect(existsSync(t.marker)).toBe(true);
  expect(readFileSync(t.seen, "utf8")).toBe("1");
});

test("--has-pass outside verify still answers the own pass", async () => {
  const t = await rig("none");
  await passedStage1(t);
  expect((await t.cli(["verify", "--full", "--card", "A-1"])).code).toBe(0);
  const own = await t.cli(["verify", "--has-pass", "--card", "A-1"]);
  expect([own.code, own.out]).toEqual([0, "pass: own"]);
  const inside = await t.cli(["verify", "--has-pass", "--card", "A-1"], {
    DEVD_VERIFY_RUNNING: "1",
  });
  expect(inside.code).toBe(1);
  expect(inside.out).toBe("a verify is running this step: it never reads an earlier pass");
});

/** The steps the last stored full result lists. */
function stepsOf(t: Awaited<ReturnType<typeof rig>>) {
  const rows = withStore(join(t.repo.home, ".devd", "devd.db"), (s) => s.listVerifications());
  const result: unknown = rows.at(-1)?.result;
  const steps: unknown =
    result !== null && typeof result === "object" ? (Reflect.get(result, "steps") ?? []) : [];
  return z
    .array(z.object({ name: z.string(), status: z.string(), duration_ms: z.number() }))
    .parse(steps);
}

test("the result lists the e2e step as ran with its duration", async () => {
  const t = await rig("none");
  t.repo.config({
    lint: ["true"],
    test: ["true"],
    command_timeout_ms: 5000,
    verify: {
      targeted_cmd: "true {files}",
      test_globs: ["test/**/*.test.ts"],
      e2e_cmd: `sh ${t.sleeping}`,
    },
  });
  await passedStage1(t);
  expect((await t.cli(["verify", "--full", "--card", "A-1"])).code).toBe(0);
  const e2e = stepsOf(t).find((x) => x.name === "e2e");
  expect(e2e?.status).toBe("ran");
  expect(e2e?.duration_ms).toBeGreaterThanOrEqual(1000);
});

test("the result lists the e2e step as skipped when the repo has no e2e command", async () => {
  const t = await rig("none");
  await passedStage1(t);
  expect((await t.cli(["verify", "--full", "--card", "A-1"])).code).toBe(0);
  const e2e = stepsOf(t).find((x) => x.name === "e2e");
  expect(e2e?.status).toBe("skipped");
});
