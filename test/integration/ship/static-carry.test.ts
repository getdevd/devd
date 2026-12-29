import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { CardId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { SHIP_DEADLINE_MS } from "../../../src/ship/ship.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { VerifyResult } from "../../../src/verify/verify.ts";
import { budget } from "../../helpers/budget.ts";
import { inClone } from "../../helpers/clone-config.ts";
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

/** Twenty lines: master and the card can change different ones and still rebase clean. */
const LINES = Array.from({ length: 20 }, (_, i) => `line ${i}\n`);
const WITH_FIX = ["fixed\n", ...LINES.slice(1)].join("");
const LAST_LINE_CHANGED = [...LINES.slice(0, 19), "changed by master\n"].join("");
const TEST_FILE = "test/greet.test.ts";

type Options = { buildOnly?: boolean; affected?: boolean };

/**
 * A repo whose lint, targeted command, fix check and test command each leave a line in a
 * log, so the test sees which steps ran. A file `fail-<name>` in the log folder makes that
 * command fail. The card changes the first line of src/a.py; the fix check fails on a
 * checkout without that change (the base) and passes with it.
 */
async function rig(opts: Options = {}) {
  const repo = await ShipRepo.create(
    { "src/a.py": LINES.join("") },
    lastingTempDir("devd-static-carry-", () => {}),
  );
  const logs = join(repo.home, "logs");
  mkdirSync(logs, { recursive: true });
  const step = (name: string, cmd = "") =>
    `echo "$PWD" >> ${logs}/${name}-ran; if [ -f ${logs}/fail-${name} ]; then exit 1; fi; ${cmd}`;
  const fixCheck = [
    `echo "$PWD" >> ${logs}/fix-ran`,
    "mkdir -p .devd",
    'if [ "$(head -n 1 src/a.py)" = fixed ]; then F=; else F=\'<failure type="AssertionError" message="x"/>\'; fi',
    `printf '<testsuites><testsuite name="${TEST_FILE}"><testcase name="greets">%s</testcase></testsuite></testsuites>' "$F" > .devd/junit.xml`,
    `if [ "$PWD" = "$DEVD_HEAD_DIR" ] && [ -f ${logs}/fail-fix ]; then F='<failure type="AssertionError" message="x"/>'; printf '<testsuites><testsuite name="${TEST_FILE}"><testcase name="greets">%s</testcase></testsuite></testsuites>' "$F" > .devd/junit.xml; fi`,
  ].join("; ");
  writeFileSync(join(logs, "targeted.sh"), `${step("targeted")}\n`);
  writeFileSync(join(logs, "affected.sh"), `${step("affected", `echo ${TEST_FILE}`)}\n`);
  repo.config({
    lint: ["sh", "-c", step("lint")],
    test: ["sh", "-c", step("tests")],
    command_timeout_ms: 2000,
    ...(opts.buildOnly === true ? { build_only: ["sh", "-c", step("build")] } : {}),
    verify: {
      cause_after_any_test_failure: false,
      after_clean_rebase: {
        review: "skip-if-same-patch",
        tests: "run",
        lint: "run",
        fix_check: "run",
      },
      targeted_cmd: `sh ${logs}/targeted.sh {files}`,
      test_globs: ["test/**/*.test.ts"],
      ...(opts.affected === true ? { affected_cmd: `sh ${logs}/affected.sh {files}` } : {}),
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
      fix_check: { command: ["sh", "-c", fixCheck], test_files: [TEST_FILE] },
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
      env: { ...repo.env(), DEVD_TEST_KEY_ONE: "sentinel-value-one", DEVD_HEAD_DIR: repo.dir },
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
  const lines = (name: string) => {
    try {
      return readFileSync(join(logs, name), "utf8").split("\n").filter(Boolean);
    } catch {
      return [];
    }
  };
  const runs = (name: string) => lines(name).length;
  /** The fix-check lines that ran in the card's worktree (the head) and elsewhere (the base). */
  const fixRuns = () => {
    const all = lines("fix-ran");
    return {
      head: all.filter((l) => l === repo.dir).length,
      base: all.filter((l) => l !== repo.dir).length,
    };
  };
  const flag = (name: string, on: boolean) => {
    const file = join(logs, `fail-${name}`);
    if (on) writeFileSync(file, "");
    else rmSync(file, { force: true });
  };
  const ship = async () => (await cli(["ship", "A-1", "--project", "p1"])).out;
  const verify = () => cli(["verify", "--card", "A-1", "--check", ".devd/check.json"]);
  const full = () => cli(["verify", "--full", "--card", "A-1"]);
  const review = async () => {
    const key = await repo.key();
    withStore(dbPath, (s) => storeReview(s, "A-1", key, "PASS"));
  };
  const row = async (stage: "static" | "full") => {
    const key = await repo.key();
    return withStore(dbPath, (s) => {
      const r = s.getVerification(CardId.parse("A-1"), key.base, key.tree, stage, "");
      return r === null ? null : { passed: r.passed, result: VerifyResult.parse(r.result) };
    });
  };
  const carried = () =>
    withStore(dbPath, (s) => s.cardEventsOfKind("A-1", "verify.static-carried"));
  const skipFile = () => {
    try {
      return readFileSync(join(repo.dir, ".devd", ".verify-result"), "utf8");
    } catch {
      return "";
    }
  };
  /** Stage 1 and the review pass at the first base; returns the head they ran on. */
  async function firstPass() {
    expect((await verify()).code).toBe(0);
    await review();
    return repo.git(["rev-parse", "HEAD"]);
  }
  return {
    repo,
    verify,
    full,
    ship,
    review,
    row,
    carried,
    skipFile,
    runs,
    fixRuns,
    flag,
    firstPass,
    logs,
  };
}

// The longest chain: 4 verify calls of at most 4 commands cut at 2 s, and git setup.
setDefaultTimeout(budget({ git: 20, calls: 1, callMs: SHIP_DEADLINE_MS }));

type Rig = Awaited<ReturnType<typeof rig>>;

/** The log counts of one command after the rebase. */
const counts = (t: Rig) => ({
  lint: t.runs("lint-ran"),
  targeted: t.runs("targeted-ran"),
  tests: t.runs("tests-ran"),
  fix: t.fixRuns(),
});

test.concurrent("a clean rebase over other files carries stage 1 and runs the full stage", async () => {
  const t = await rig();
  const firstHead = await t.firstPass();
  expect(counts(t)).toEqual({ lint: 1, targeted: 1, tests: 0, fix: { head: 1, base: 1 } });
  await t.repo.moveMain("docs/other.md", "notes\n");
  const res = await t.full();
  expect(res.err).toBe("");
  expect(res.code).toBe(0);
  // After the rebase: one lint, one targeted, one head fix check, no base one, one full test.
  expect(counts(t)).toEqual({ lint: 2, targeted: 2, tests: 1, fix: { head: 2, base: 1 } });
  const stage1 = await t.row("static");
  expect(stage1?.passed).toBe(true);
  expect(stage1?.result.carry?.skipped).toEqual(["static"]);
  expect(stage1?.result.carry?.carried_from).toBe(firstHead);
  expect((await t.row("full"))?.passed).toBe(true);
  expect(res.out).toContain("stage 1: carried from");
  expect(t.skipFile()).toContain("skipped static:");
  const events = t.carried();
  expect(events).toHaveLength(1);
  expect(events[0]?.data.from_base).toBeString();
  expect(events[0]?.data.carried_from).toBe(firstHead);
});

test.concurrent("a shared file runs stage 1 again", async () => {
  const t = await rig();
  await t.firstPass();
  await t.repo.moveMain("src/a.py", LAST_LINE_CHANGED);
  const res = await t.full();
  expect(res.code).toBe(1);
  expect(res.err).toContain("no-static-pass");
  expect(await t.row("static")).toBeNull();
  expect(t.carried()).toHaveLength(0);
});

test.concurrent("a build-only repo gets no carry", async () => {
  const t = await rig({ buildOnly: true });
  await t.firstPass();
  await t.repo.moveMain("docs/other.md", "notes\n");
  const res = await t.full();
  expect(res.code).toBe(1);
  expect(res.err).toContain("no-static-pass");
  expect(await t.row("static")).toBeNull();
  expect(t.carried()).toHaveLength(0);
});

test.concurrent("a rebase that devd did not make gets no carry", async () => {
  const t = await rig();
  await t.firstPass();
  await t.repo.moveMain("docs/other.md", "notes\n");
  await t.repo.git(["fetch", "-q", "origin"]);
  await t.repo.git(["rebase", "-q", "origin/main"]);
  const first = await t.full();
  expect(first.code).toBe(1);
  expect(first.err).toContain("no-static-pass");
  expect(await t.row("static")).toBeNull();
  // A record that names another tree is no record of this rebase.
  const head = await t.repo.git(["rev-parse", "HEAD"]);
  t.repo.write(
    ".devd/clean-rebase.json",
    JSON.stringify({ from_tree: "0".repeat(40), to_head: head }),
  );
  const second = await t.full();
  expect(second.code).toBe(1);
  expect(second.err).toContain("no-static-pass");
  expect(await t.row("static")).toBeNull();
  expect(t.carried()).toHaveLength(0);
});

const FAILING: readonly ("lint" | "targeted" | "fix")[] = ["lint", "targeted", "fix"];
for (const name of FAILING) {
  test.concurrent(`a failing ${name} command on the rebased tree stops the carry`, async () => {
    const t = await rig();
    await t.firstPass();
    await t.repo.moveMain("docs/other.md", "notes\n");
    t.flag(name, true);
    const res = await t.full();
    expect(res.code).toBe(1);
    expect(res.err).toContain("no-static-pass");
    expect(res.out).toContain("stage 1: no carry: ");
    expect(res.out).toContain(name === "fix" ? "fix check" : name === "lint" ? "lint" : "targeted");
    expect(await t.row("static")).toBeNull();
    expect(t.carried()).toHaveLength(0);
    expect(t.runs("tests-ran")).toBe(0);
    // The next stage 1 runs every step, the base fix check too.
    t.flag(name, false);
    const base = t.fixRuns().base;
    expect((await t.verify()).code).toBe(0);
    expect(t.fixRuns().base).toBe(base + 1);
  });
}

test.concurrent("with affected_cmd set the affected command runs once and the carry holds", async () => {
  const t = await rig({ affected: true });
  await t.firstPass();
  expect(t.runs("affected-ran")).toBe(1);
  await t.repo.moveMain("docs/other.md", "notes\n");
  const res = await t.full();
  expect(res.code).toBe(0);
  expect(t.runs("affected-ran")).toBe(2);
  expect(t.carried()).toHaveLength(1);
});

test.concurrent("with affected_cmd set the earlier targeted tests run again", async () => {
  const t = await rig({ affected: true });
  await t.firstPass();
  expect(t.runs("targeted-ran")).toBe(1);
  // The selector now names no test: the earlier targeted file must still run.
  writeFileSync(join(t.logs, "affected.sh"), `echo "$PWD" >> ${t.logs}/affected-ran\n`);
  await t.repo.moveMain("docs/other.md", "notes\n");
  const res = await t.full();
  expect(res.code).toBe(0);
  expect(t.runs("targeted-ran")).toBe(2);
  expect(t.carried()).toHaveLength(1);
});

test.concurrent("a carried stage 1 never ends in a full PASS that did not run", async () => {
  const t = await rig();
  await t.firstPass();
  expect((await t.full()).code).toBe(0);
  expect(t.runs("tests-ran")).toBe(1);
  await t.repo.moveMain("docs/other.md", "notes\n");
  expect((await t.full()).code).toBe(0);
  expect(t.runs("tests-ran")).toBe(2);
  const skipped = (await t.row("full"))?.result.carry?.skipped ?? [];
  expect(skipped).not.toContain("full");
  // A failing test command on a later rebase: the full stage runs at that key and fails.
  t.flag("tests", true);
  await t.repo.moveMain("docs/third.md", "more notes\n");
  const res = await t.full();
  expect(res.code).toBe(1);
  expect(t.runs("tests-ran")).toBe(3);
  expect(await t.row("full")).toMatchObject({ passed: false });
  expect(await t.ship()).toContain("no-full-pass");
});

test.concurrent("the carry chains over a second clean rebase and keeps the first head", async () => {
  const t = await rig();
  const firstHead = await t.firstPass();
  t.flag("tests", true);
  await t.repo.moveMain("docs/other.md", "notes\n");
  const first = await t.full();
  expect(first.code).toBe(1);
  expect((await t.row("full"))?.passed).toBe(false);
  await t.repo.moveMain("docs/third.md", "more notes\n");
  t.flag("tests", false);
  const second = await t.full();
  expect(second.err).toBe("");
  expect(second.code).toBe(0);
  const stage1 = await t.row("static");
  expect(stage1?.result.carry?.carried_from).toBe(firstHead);
  expect(stage1?.result.carry?.head).toBe(await t.repo.git(["rev-parse", "HEAD"]));
});
