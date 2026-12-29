import { expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { shipDeadlineMs } from "../../../src/cli/ship.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { clockDeadline } from "../../../src/core/deadline.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { SHIP_DEADLINE_MS } from "../../../src/ship/ship.ts";
import {
  type GitRunner,
  gitRunner,
  lastOutput,
  ShipGit,
  timedOutText,
} from "../../../src/vcs/git.ts";
import { budget } from "../../helpers/budget.ts";
import { inClone } from "../../helpers/clone-config.ts";
import { FakeCodeHost } from "../../helpers/fake-code-host.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { nap, realClock, waitForFile } from "../../helpers/race.ts";
import { ShipRepo, storeReview, storeVerify, withStore } from "../../helpers/ship-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

// The worst test: 10 git children of the test itself and one ship call. The call's deadline
// is on the fake clock; in real time the hook ends when the test releases it.
setDefaultTimeout(budget({ git: 10, calls: 1, callMs: SHIP_DEADLINE_MS }));

/** The longest the test waits for the runner to read the hook's output. */
const OUTPUT_WAIT_MS = 5_000;

/** True when `read()` holds `part` within `OUTPUT_WAIT_MS` of real time. */
async function waitForText(read: () => string, part: string): Promise<boolean> {
  const deadline = realClock.now() + OUTPUT_WAIT_MS;
  while (!read().includes(part)) {
    if (realClock.now() > deadline) return false;
    await nap();
  }
  return true;
}

/** The repo's `command_timeout_ms` in these tests: 45 minutes. */
const COMMAND_MS = 2_700_000;
/** The time a slow hook takes on the ship call's clock: more than the 90 s default. */
const HOOK_CLOCK_MS = 95_000;
/** In a hook body: wait here until the test releases the hook. */
const HELD = "@held@";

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

const PASS_REPLY = { message: JSON.stringify({ verdict: "PASS", findings: [] }), usage: null };

/**
 * A card ready to land by a push to `main` of a local bare origin, with a pre-push hook
 * (`body` after its start marker). `ship` runs `devd ship A-1` with real git. Each push is
 * counted with its time budget. When `hookClockMs` is set, the hook waits for a release
 * file (`HELD` in `body`); once the hook runs, the clock of the ship call moves by that much
 * and then the hook is released: the hook's time as the call's deadline sees it.
 */
async function setup(body: string, hookClockMs?: number, awaitOutput?: string) {
  const repo = await ShipRepo.create(
    {},
    lastingTempDir("devd-ship-hook-", () => {}),
  );
  repo.config({ ship_mode: "direct", command_timeout_ms: COMMAND_MS });
  await repo.commit(
    { "src/greet.ts": "export const greet = (name: string) => 'hello, ' + name;\n" },
    "Add the greeting\n\nThe app greets by name.",
  );
  mkdirSync(join(repo.home, ".devd"), { recursive: true });
  writeFileSync(join(repo.home, ".devd", "config.json"), JSON.stringify(inClone(config, repo.dir)));
  const started = join(repo.home, "hook-started");
  const release = join(repo.home, "hook-release");
  const wait = `while [ ! -e '${release}' ]; do sleep 0.05; done`;
  const hook = join(repo.dir, ".git", "hooks", "pre-push");
  // The start marker comes after the output before the hold: the clock moves on the marker,
  // so the output must already be written when the call is cut.
  const mark = `echo run >> '${started}'`;
  const script = body.includes(HELD) ? body.replace(HELD, `${mark}\n${wait}`) : `${mark}\n${body}`;
  writeFileSync(hook, `#!/bin/sh\n${script}\n`);
  chmodSync(hook, 0o755);
  const tracker = new FakeTracker(STATES);
  tracker.put("A-1", "In Progress", "Greet the user", "The app greets the user by name.");
  const { factory } = fakeFactory({ one: tracker });
  const clock = new SupervisedClock(10_000);
  const host = new FakeCodeHost(repo.remote, clock);
  const reviewer = new FakeReviewer(() => ok(PASS_REPLY));
  const key = await repo.key();
  withStore(join(repo.home, ".devd", "devd.db"), (s) => {
    storeVerify(s, "A-1", key, true);
    storeReview(s, "A-1", key, "PASS");
  });
  const pushes: number[] = [];
  // What the push's reader has taken from git's stdout, where git relays the hook's output.
  let seen = "";
  let lastPush: Promise<unknown> = Promise.resolve();
  let handshake: Promise<void> = Promise.resolve();
  let outputRead = true;
  async function ship(flags: readonly string[] = []) {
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
        throw new Error("these tests never start a session");
      },
      git: (d) => {
        const real = gitRunner({
          ...d,
          onStdout: (text) => {
            seen += text;
          },
        });
        return (req) => {
          if (req.args[0] !== "push") return real(req);
          pushes.push(req.timeoutMs);
          const work = real(req);
          lastPush = work;
          if (hookClockMs !== undefined) {
            // Not awaited: the ship call must already wait for the push when the clock moves.
            handshake = (async () => {
              try {
                await waitForFile(started);
                // The hook's marker does not prove that git relayed the hook's output and that
                // the runner read it: a cut before that loses the output. Wait until it is read.
                outputRead = await waitForText(() => seen, awaitOutput ?? "");
              } finally {
                // Always move the clock and release the hook, so a failed wait ends the push.
                clock.advance(hookClockMs);
                writeFileSync(release, "");
              }
            })();
          }
          return work;
        };
      },
      codeHost: host.factory(),
      readStdin: async () => "",
    };
    const code = await main(["ship", "A-1", "--project", "p1", ...flags], deps);
    // A push that was cut is killed; wait for it, so a later read of the remote is final.
    await lastPush;
    await handshake;
    // The runner must have read the hook's output before the cut.
    expect(outputRead).toBe(true);
    return { code, out: out.trim(), err: errText };
  }
  return {
    repo,
    ship,
    pushes,
    hookRan: () => existsSync(started),
    hookRuns: () =>
      existsSync(started) ? readFileSync(started, "utf8").split("\n").filter(Boolean).length : 0,
  };
}

test("a hooks directory set in git config with an executable pre-push hook gives the repo command time", async () => {
  const repo = await ShipRepo.create(
    {},
    lastingTempDir("devd-ship-hook-", () => {}),
  );
  repo.config({ command_timeout_ms: COMMAND_MS });
  const clock = new SupervisedClock(10_000);
  const git = gitRunner({ clock, logger: new MemoryLogger(clock), env: repo.env() });
  // No hook yet: the default.
  expect(await shipDeadlineMs(git, repo.dir, undefined)).toBe(SHIP_DEADLINE_MS);
  const hooks = join(repo.home, "shared-hooks");
  mkdirSync(hooks, { recursive: true });
  writeFileSync(join(hooks, "pre-push"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(hooks, "pre-push"), 0o755);
  // The hook file exists, but git does not use its directory yet.
  expect(await shipDeadlineMs(git, repo.dir, undefined)).toBe(SHIP_DEADLINE_MS);
  await repo.git(["config", "core.hooksPath", hooks]);
  expect(existsSync(join(repo.dir, ".git", "hooks", "pre-push"))).toBe(false);
  expect(await shipDeadlineMs(git, repo.dir, undefined)).toBe(COMMAND_MS);
  expect(await shipDeadlineMs(git, join(repo.dir, "src"), 45)).toBe(45_000);
  chmodSync(join(hooks, "pre-push"), 0o644);
  expect(await shipDeadlineMs(git, repo.dir, undefined)).toBe(SHIP_DEADLINE_MS);
});

test("ship with no --timeout waits for a pre-push hook that takes longer than 90 s", async () => {
  const t = await setup(`${HELD}\nexit 0`, HOOK_CLOCK_MS);
  const before = await t.repo.remoteRef("refs/heads/main");
  const res = await t.ship();
  expect(res.out).toBe("merged");
  expect(res.code).toBe(0);
  expect(t.hookRan()).toBe(true);
  // The push got the repo command time, not the 90 s default.
  expect(t.hookRuns()).toBe(1);
  expect(t.pushes).toEqual([COMMAND_MS]);
  const after = await t.repo.remoteRef("refs/heads/main");
  expect(after).not.toBe(before);
  expect(after).toBe(await t.repo.git(["rev-parse", "HEAD"]));
});

test("control: the same hook under a 30 s deadline is refused timed-out and nothing lands", async () => {
  const t = await setup(`${HELD}\nexit 0`, HOOK_CLOCK_MS);
  const before = await t.repo.remoteRef("refs/heads/main");
  const res = await t.ship(["--timeout", "30"]);
  expect(res.out).toStartWith("refused timed-out");
  expect(res.code).toBe(1);
  expect(t.hookRan()).toBe(true);
  expect(t.pushes).toEqual([30_000]);
  expect(await t.repo.remoteRef("refs/heads/main")).toBe(before);
});

test("a hook cut at the deadline leaves its last output in the refusal and in the stored call", async () => {
  const t = await setup(
    `echo 'FAILED tests/test_greet.py::test_name'\n${HELD}\nexit 0`,
    HOOK_CLOCK_MS,
    "FAILED tests/test_greet.py::test_name",
  );
  // The hook writes its output, then its start marker, then holds.
  const script = readFileSync(join(t.repo.dir, ".git", "hooks", "pre-push"), "utf8");
  const order = ["echo 'FAILED", "hook-started", "hook-release"].map((part) =>
    script.indexOf(part),
  );
  expect(order.every((at) => at >= 0)).toBe(true);
  expect(order).toEqual([...order].sort((x, y) => x - y));
  const res = await t.ship(["--timeout", "30"]);
  expect(res.out).toStartWith("refused timed-out");
  expect(res.out).toContain(
    "git push did not answer in time: git push timed out; its last output:",
  );
  expect(res.out).toContain("FAILED tests/test_greet.py::test_name");
  const stored = withStore(join(t.repo.home, ".devd", "devd.db"), (s) =>
    s.eventsOfKind("ship.call").map((e) => String(e.data.reason)),
  );
  expect(stored).toHaveLength(1);
  expect(stored[0]).toContain("FAILED tests/test_greet.py::test_name");
});

test("a failed hook with its failure far above the end leaves all its output in a named file", async () => {
  // 300 lines of cleanup noise follow the failure: more than the 2000 characters the refusal keeps.
  const noise =
    "i=0; while [ $i -lt 300 ]; do echo 'Volume removed cleanup line'; i=$((i+1)); done";
  const t = await setup(`echo 'FAILED tests/test_greet.py::test_far_above'\n${noise}\nexit 1`);
  // A hook with no hold writes its start marker first.
  const script = readFileSync(join(t.repo.dir, ".git", "hooks", "pre-push"), "utf8");
  expect(script.indexOf("hook-started")).toBeLessThan(script.indexOf("echo 'FAILED"));
  expect(script.indexOf("hook-started")).toBeGreaterThan(0);
  const res = await t.ship([]);
  expect(res.out).toStartWith("refused push-rejected");
  expect(res.out).not.toContain("test_far_above");
  const path = /all output: (\S+\.txt)/.exec(res.out)?.[1] ?? "";
  expect(path).toStartWith(join(t.repo.home, ".devd", "tmp", "push-output"));
  expect(readFileSync(path, "utf8")).toContain("FAILED tests/test_greet.py::test_far_above");
  const stored = withStore(join(t.repo.home, ".devd", "devd.db"), (s) =>
    s.eventsOfKind("ship.call").map((e) => String(e.data.reason)),
  );
  expect(stored[0]).toContain(`all output: ${path}`);
  // Only this user can read the output, which can hold what a hook printed.
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
  expect(statSync(dirname(dirname(path))).mode & 0o777).toBe(0o700);
  // A second failure of the same worktree gets its own file; the first one stays.
  const again = await t.ship([]);
  const second = /all output: (\S+\.txt)/.exec(again.out)?.[1] ?? "";
  expect(second).not.toBe(path);
  expect(readFileSync(path, "utf8")).toContain("test_far_above");
});

test("a failure followed by more than 1 MiB of output is still in the file", async () => {
  const line = "x".repeat(1023);
  const noise = `i=0; while [ $i -lt 1100 ]; do echo '${line}'; i=$((i+1)); done`;
  const t = await setup(`echo 'FAILED tests/test_greet.py::test_before_1mib'\n${noise}\nexit 1`);
  const res = await t.ship([]);
  const path = /all output: (\S+\.txt)/.exec(res.out)?.[1] ?? "";
  const text = readFileSync(path, "utf8");
  expect(text.length).toBeGreaterThan(1024 * 1024);
  expect(text).toContain("FAILED tests/test_greet.py::test_before_1mib");
});

test("a hook cut at the deadline names the file with all its output", async () => {
  const t = await setup(
    `echo 'FAILED tests/test_greet.py::test_cut'\n${HELD}\nexit 0`,
    HOOK_CLOCK_MS,
    "FAILED tests/test_greet.py::test_cut",
  );
  const res = await t.ship(["--timeout", "30"]);
  expect(res.out).toStartWith("refused timed-out");
  const path = /all output: (\S+\.txt)/.exec(res.out)?.[1] ?? "";
  expect(readFileSync(path, "utf8")).toContain("FAILED tests/test_greet.py::test_cut");
});

test("a push that succeeds writes no output file", async () => {
  const t = await setup("echo 'all passed'\nexit 0");
  const res = await t.ship([]);
  expect(res.out).not.toContain("all output:");
  expect(existsSync(join(t.repo.home, ".devd", "push-output"))).toBe(false);
});

test("the kept output is the end of each stream, at most 2000 characters each", () => {
  expect(timedOutText("push", lastOutput({ stdout: " \n", stderr: "" }))).toBe(
    "git push timed out",
  );
  const last = lastOutput({ stdout: `${"a".repeat(5000)}OUT\n`, stderr: "ERR\n" });
  expect(last.endsWith("OUT\nERR")).toBe(true);
  expect(last.length).toBe(2004);
  // A long stderr does not push the hook's stdout out of the kept text.
  const both = lastOutput({ stdout: "FAILED test_name\n", stderr: `${"e".repeat(9000)}END\n` });
  expect(both.startsWith("FAILED test_name\n")).toBe(true);
  expect(both.endsWith("END")).toBe(true);
  expect(both.length).toBeLessThanOrEqual(4001);
});

test("a push that fails just after the deadline leaves both streams in the refusal", async () => {
  const clock = new FakeClock();
  type Answer = Awaited<ReturnType<GitRunner>>;
  let finish: (a: Answer) => void = () => {};
  const runner: GitRunner = (req) =>
    req.args[0] === "push"
      ? new Promise<Answer>((resolve) => {
          finish = resolve;
        })
      : Promise.resolve(ok({ exitCode: 0, stdout: "/r\n", stderr: "" }));
  const git = await ShipGit.open("/r", runner, clockDeadline(clock, 30_000));
  if (!git.ok) throw new Error(git.error.detail);
  const pushed = git.value.pushWithLease("main", null, "abc");
  clock.advance(30_000);
  // The command ends on its own in the grace period, before the runner's timer cuts it.
  finish(ok({ exitCode: 1, stdout: "FAILED test_name\n", stderr: "hook declined\n" }));
  const res = await pushed;
  expect(res.ok).toBe(false);
  if (res.ok) return;
  expect(res.error.kind).toBe("timed-out");
  expect(res.error.detail).toBe("git push did not answer in time: FAILED test_name\nhook declined");
});

test("a hook that fails leaves the test output it wrote to stdout in the refusal", async () => {
  const t = await setup("echo 'FAILED tests/test_greet.py::test_name'\nexit 1");
  const res = await t.ship();
  expect(res.out).toStartWith("refused push-rejected");
  expect(res.out).toContain("FAILED tests/test_greet.py::test_name");
  expect(res.out).toContain("failed to push");
});

test("a pre-push hook that exits 1 is the push refusal, after one push", async () => {
  const t = await setup("exit 1");
  const before = await t.repo.remoteRef("refs/heads/main");
  const res = await t.ship();
  expect(res.out).toStartWith("refused push-rejected");
  expect(res.out).not.toContain("timed-out");
  expect(res.code).toBe(1);
  expect(t.hookRan()).toBe(true);
  expect(t.hookRuns()).toBe(1);
  expect(t.pushes).toEqual([COMMAND_MS]);
  expect(await t.repo.remoteRef("refs/heads/main")).toBe(before);
});
