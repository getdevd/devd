/**
 * The effort of an Engineer start, which makes a real git worktree: `devd spawn engineer`
 * and `devd worker start` run through the real Claude runner, and the systemd-run request
 * it makes is read. (The other roles and the resumes are in test/unit/sessions.)
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunOutput, RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSlotPorts } from "../../helpers/fake-slot-ports.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { fakeProbe, TEST_VERSION, whichAll, writeRepoConfig } from "../../helpers/preflight.ts";
import { specPass } from "../../helpers/spec-pass.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Each start makes git children, each killed at its 60 s deadline.
setDefaultTimeout(8 * 12 * 60_000 + 30_000);

const ATTEMPT = "11111111-1111-4111-8111-111111111111";
const LEVELS = "low, medium, high, xhigh, max";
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

type Inherit = {
  readonly CLAUDE_CODE_EFFORT_LEVEL?: string;
  readonly CLAUDE_CODE_ALWAYS_ENABLE_EFFORT?: string;
};
const SET: Inherit = { CLAUDE_CODE_EFFORT_LEVEL: "high", CLAUDE_CODE_ALWAYS_ENABLE_EFFORT: "1" };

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

async function world(effort: unknown, inherit: Inherit) {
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
      ...(effort === undefined ? {} : { effort }),
    }),
  );
  const tracker = new FakeTracker(STATES);
  tracker.put(
    "A-1",
    "Todo",
    "Greet",
    "Say hello.\n\n## Acceptance criteria\nC1 | kind: unit | assert: It works.",
  );
  const clock = new SupervisedClock(1_000_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  for (const [card, description] of tracker.descriptions)
    specPass(opened.value, card, description, tracker.cards.get(card)?.title);
  opened.value.close();
  const logger = new MemoryLogger(clock);
  const launches: RunRequest[] = [];
  let built = 0;
  const box = { dir: tempDir(), ports: new FakeSlotPorts() };

  async function cli(argv: readonly string[], stdin = "") {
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
        ...inherit,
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
        built += 1;
        return createClaudeRunner({
          ...d,
          logger,
          exec: fakeExec(launches),
        });
      },
      readStdin: async () => stdin,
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

  const writeEffort = (e: unknown) =>
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({
        claude_model: "claude-opus-5-5",
        connections: { one: connection },
        projects: { p1: { repo: repo.dir, connection: "one" } },
        effort: e,
      }),
    );
  const local = () => cli(["spawn", "engineer", "--card", "A-1"]);
  const remote = (attempt: string = ATTEMPT) =>
    cli(
      ["worker", "start"],
      JSON.stringify({
        attempt,
        card: "A-1",
        project: "p1",
        repo_path: repo.dir,
        brief: "go",
        card_text: { connection: "one", title: "Greet", description: "Say hello." },
      }),
    );
  const rows = () => {
    const s = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return s.value.listSessions();
    } finally {
      s.value.close();
    }
  };
  return { local, remote, writeEffort, launches, rows, built: () => built };
}

/** What the one systemd-run request carries about effort. */
function effortOf(launches: readonly RunRequest[]) {
  expect(launches).toHaveLength(1);
  const args = launches[0]?.args ?? [];
  const argv = args.slice(args.indexOf("claude") + 1);
  const value = (name: string) => argv[argv.indexOf(name) + 1];
  const has = (name: string) => argv.includes(name);
  const settings = has("--settings") ? JSON.parse(value("--settings") ?? "{}") : undefined;
  return {
    flag: has("--effort") ? value("--effort") : undefined,
    env: launches[0]?.env?.CLAUDE_CODE_EFFORT_LEVEL,
    always: launches[0]?.env?.CLAUDE_CODE_ALWAYS_ENABLE_EFFORT,
    settingsLevel: settings?.env?.CLAUDE_CODE_EFFORT_LEVEL,
  };
}

type Via = "local" | "remote";
const PATHS: readonly [string, Via][] = [
  ["local start", "local"],
  ["remote start", "remote"],
];

describe("an Engineer start and its effort", () => {
  for (const [name, via] of PATHS) {
    test(`${name}: engineer set to low shows low in the flag, the env and the settings`, async () => {
      const w = await world({ engineer: "low" }, SET);
      const res = await w[via]();
      expect(res.code).toBe(0);
      expect(effortOf(w.launches)).toEqual({
        flag: "low",
        env: "low",
        always: "1",
        settingsLevel: "low",
      });
    });

    test(`${name}: engineer with no key passes no effort and leaves the inherited values`, async () => {
      const w = await world(undefined, SET);
      expect((await w[via]()).code).toBe(0);
      expect(effortOf(w.launches)).toEqual({
        flag: undefined,
        env: "high",
        always: "1",
        settingsLevel: undefined,
      });
    });

    test(`${name}: with nothing inherited, ALWAYS_ENABLE stays absent`, async () => {
      const w = await world({ engineer: "low" }, {});
      expect((await w[via]()).code).toBe(0);
      expect(effortOf(w.launches)).toEqual({
        flag: "low",
        env: "low",
        always: undefined,
        settingsLevel: "low",
      });
    });

    test(`${name}: a bad stored value refuses, with no record and no process`, async () => {
      const w = await world({ engineer: "ultra" }, SET);
      const res = await w[via]();
      expect(res.code).not.toBe(0);
      expect(res.err + res.out).toContain("effort.engineer");
      expect(res.err + res.out).toContain(LEVELS);
      expect(w.built()).toBe(0);
      expect(w.launches).toHaveLength(0);
      expect(w.rows()).toEqual([]);
    });
  }
});

describe("a changed key reaches the next remote start", () => {
  test("remote start: engineer low, then high after the key changes, shows high on all surfaces", async () => {
    const w = await world({ engineer: "low" }, {});
    expect((await w.remote()).code).toBe(0);
    const first = effortOf(w.launches);
    w.launches.length = 0;
    w.writeEffort({ engineer: "high" });
    const again = await w.remote("22222222-2222-4222-8222-222222222222");
    expect(again.code).toBe(0);
    expect(first).toEqual({ flag: "low", env: "low", always: undefined, settingsLevel: "low" });
    expect(effortOf(w.launches)).toEqual({
      flag: "high",
      env: "high",
      always: undefined,
      settingsLevel: "high",
    });
  });
});
