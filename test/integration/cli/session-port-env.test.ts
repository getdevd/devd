/**
 * The variables devd stores for an Engineer session (a port range and a compose name) reach
 * the session and the test command of `devd verify`: the real spawn and verify entry points.
 */
import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import type { Clock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunOutput, RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSlotPorts } from "../../helpers/fake-slot-ports.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { execBounded } from "../../helpers/gate-exec.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { fakeProbe, TEST_VERSION, whichAll, writeRepoConfig } from "../../helpers/preflight.ts";
import { ShipRepo } from "../../helpers/ship-repo.ts";
import { specPass } from "../../helpers/spec-pass.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { lastingTempDir, tempDir, withoutLiveOutputLine } from "../../helpers/tmp.ts";

// One spawn (git children cut at 60 s each, none waits) and one stage 1 verify.
setDefaultTimeout(30_000);

const STATES = ["Backlog", "Todo", "In Progress", "In Review", "Done"].map((name) => ({
  id: `s-${name}`,
  name,
}));
const connection = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "KEY",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
};

const output = (stdout = ""): RunOutput => ({
  pid: 1,
  exitCode: 0,
  signal: null,
  timedOut: false,
  stdout,
  stderr: "",
  truncated: false,
  durationMs: 1,
});

/** Runs nothing; keeps the systemd-run requests. The unit is up once systemd-run was called. */
function fakeExec(launches: RunRequest[]) {
  return async (req: RunRequest) => {
    if (req.cmd === "systemd-run") launches.push(req);
    if (req.cmd === "systemctl") return ok(output(launches.length > 0 ? "active\n" : "inactive\n"));
    return ok(output(req.cmd === "claude" ? "1.0.0\n" : ""));
  };
}

async function world(clock: Clock = new SupervisedClock(1_000_000)) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  mkdirSync(join(home, ".claude"));
  const repo = await GitRepo.create({ "README.md": "one\n" }, tempDir());
  writeRepoConfig(repo.dir);
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      connections: { one: connection },
      projects: { p1: { repo: repo.dir, connection: "one" } },
    }),
  );
  const tracker = new FakeTracker(STATES);
  const criteria = "## Goal\n\ng\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: it works\n";
  tracker.put("A-1", "Backlog", "No base", criteria);
  tracker.put("A-2", "Done", "Merged base");
  tracker.put("A-3", "Backlog", "Merged base card", criteria);
  tracker.links.push({ blocker: "A-2", blocked: "A-3" });
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  for (const [card, description] of tracker.descriptions)
    specPass(opened.value, card, description, tracker.cards.get(card)?.title);
  opened.value.close();
  const logger = new MemoryLogger(clock);
  const launches: RunRequest[] = [];
  const box = { dir: tempDir(), ports: new FakeSlotPorts() };

  async function cli(argv: readonly string[], env: CliDeps["env"] = {}) {
    let out = "";
    let errText = "";
    const deps: CliDeps = {
      clock,
      cwd: repo.dir,
      env: {
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        PATH: "/usr/bin:/bin",
        HOME: home,
        KEY: "k",
        DEVD_BOX_DIR: box.dir,
        DEVD_BOX_MAX_CHILDREN: "9",
        ...env,
      },
      which: whichAll,
      probe: fakeProbe(),
      version: TEST_VERSION,
      tracker: fakeFactory({ one: tracker }).factory,
      reviewer: () => {
        throw new Error("not used");
      },
      verifyResults: storedVerifyResults,
      git: gitRunner,
      codeHost: () => {
        throw new Error("not used");
      },
      slotPorts: () => box.ports,
      runner: (d) => {
        return createClaudeRunner({
          ...d,
          logger,
          exec: fakeExec(launches),
        });
      },
      readStdin: async () => "",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        errText += t;
      },
    };
    const code = await main(argv, deps);
    return { code, out, err: errText };
  }

  return { cli, launches, tracker, home, clock };
}

const NAMES: string[] = ["DEVD_PORT_BASE", "COMPOSE_PROJECT_NAME"];

test("the variables devd stores for a session reach the session and the test command", async () => {
  const w = await world();
  expect((await w.cli(["card", "move", "A-1", "ready", "--project", "p1"])).code).toBe(0);
  expect((await w.cli(["spawn", "engineer", "--card", "A-1"])).code).toBe(0);
  const launch = w.launches[0];
  if (launch === undefined) throw new Error("no launch");
  // The stand-in model: run the launch command of the unit for real, with the unit's own
  // environment. The `claude` it finds writes its process environment to a file.
  const sessionEnvFile = join(w.home, "session.env");
  const bin = join(w.home, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "claude"), `#!/bin/sh\nenv > ${sessionEnvFile}\n`, { mode: 0o755 });
  const words = (launch.args ?? []).map((word) => word.replaceAll("$$", "$"));
  const [cmd = "", ...args] = words.slice(words.indexOf("--", words.indexOf("new-session")) + 1);
  const ran = await execBounded({
    cmd,
    args,
    env: { ...launch.env, PATH: `${bin}:/usr/bin:/bin` },
    cwd: tempDir(),
    purpose: "test: stand-in model",
  });
  expect(ran.exitCode).toBe(0);
  const sessionEnv = Object.fromEntries(
    readFileSync(sessionEnvFile, "utf8")
      .split("\n")
      .filter((line) => NAMES.some((n) => line.startsWith(`${n}=`)))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
  const opened = Store.open(join(w.home, ".devd", "devd.db"), w.clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  expect(typeof opened.value.portBaseOf).toBe("function");
  const stored = opened.value.portBaseOf("A-1", "hq", w.clock.now());
  opened.value.close();
  expect(sessionEnv.DEVD_PORT_BASE).toBe(String(stored));
  expect(Number(stored) % 100).toBe(0);
  expect(sessionEnv.COMPOSE_PROJECT_NAME).toBe("a-1");

  // The real verify, run with that environment, hands it to the repo's test command.
  const repo = await ShipRepo.create(
    { "src/a.py": "line 0\n" },
    lastingTempDir("devd-port-env-", () => {}),
  );
  const out = join(tempDir("devd-port-env-out-"), "test.env");
  const fixCheck = [
    "mkdir -p .devd",
    `printf '%s\\n%s\\n' "DEVD_PORT_BASE=$DEVD_PORT_BASE" "COMPOSE_PROJECT_NAME=$COMPOSE_PROJECT_NAME" > ${out}`,
    'if [ "$(head -n 1 src/a.py)" = fixed ]; then F=; else F=\'<failure type="AssertionError" message="x"/>\'; fi',
    `printf '<testsuites><testsuite name="test/greet.test.ts"><testcase name="greets">%s</testcase></testsuite></testsuites>' "$F" > .devd/junit.xml`,
  ].join("; ");
  repo.config({
    lint: ["true"],
    test: ["true"],
    command_timeout_ms: 5000,
    verify: { targeted_cmd: "true {files}", test_globs: ["test/**/*.test.ts"] },
  });
  await repo.commit(
    { "src/a.py": "fixed\n", "test/greet.test.ts": "// stands in for the test\n" },
    "Add the greeting\n\nThe app greets.",
  );
  mkdirSync(join(repo.home, ".devd"), { recursive: true });
  writeFileSync(
    join(repo.home, ".devd", "config.json"),
    JSON.stringify({
      connections: { one: { ...connection, api_key_env: "DEVD_TEST_KEY_ONE" } },
      projects: { p1: { repo: "/r/example-handle2/one", connection: "one" } },
    }),
  );
  repo.write(
    ".devd/check.json",
    JSON.stringify({
      fix_check: { command: ["sh", "-c", fixCheck], test_files: ["test/greet.test.ts"] },
      targeted_tests: ["test/greet.test.ts"],
    }),
  );
  const tracker = new FakeTracker(STATES);
  tracker.put("A-1", "In Progress", "Greet", "The app greets.");
  let errText = "";
  const code = await main(["verify", "--card", "A-1", "--check", ".devd/check.json"], {
    clock: w.clock,
    env: { ...repo.env(), DEVD_TEST_KEY_ONE: "k", ...sessionEnv },
    cwd: repo.dir,
    out: () => {},
    err: (t) => {
      errText += withoutLiveOutputLine(t);
    },
    verifyResults: storedVerifyResults,
    which: () => null,
    tracker: fakeFactory({ one: tracker }).factory,
    reviewer: () => {
      throw new Error("not used");
    },
    codeHost: () => {
      throw new Error("not used");
    },
    runner: () => {
      throw new Error("this test never starts a session");
    },
    git: (d) => gitRunner(d),
    readStdin: async () => "",
  });
  expect({ code, errText }).toEqual({ code: 0, errText: expect.any(String) });
  const seen = readFileSync(out, "utf8");
  expect(seen).toContain(`DEVD_PORT_BASE=${stored}`);
  expect(seen).toContain("COMPOSE_PROJECT_NAME=a-1");
  expect(readFileSync(sessionEnvFile, "utf8")).toContain(`DEVD_PORT_BASE=${stored}`);
});
