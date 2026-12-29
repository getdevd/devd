import { expect } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../src/cli/deps.ts";
import { main } from "../../src/cli/router.ts";
import { type Clock, FakeClock } from "../../src/core/clock.ts";
import { CardId, LinearId } from "../../src/core/ids.ts";
import { ok } from "../../src/core/result.ts";
import type { RunOutput, RunRequest } from "../../src/core/run.ts";
import { type CardClass, type NewSession, Store } from "../../src/core/store.ts";
import { storedVerifyResults } from "../../src/gates/review/verify-results.ts";
import { createClaudeRunner } from "../../src/sessions/claude/runner.ts";
import type { SessionRunnerFactory } from "../../src/sessions/runner.ts";
import { FakeTracker, fakeFactory } from "./fake-tracker.ts";
import { fakeProbe, TEST_VERSION, whichAll, writeRepoConfig } from "./preflight.ts";
import { specPass } from "./spec-pass.ts";
import { NO_GIT } from "./stub-runner.ts";
import { tempDir } from "./tmp.ts";

// The three entry points that launch a session, through the real runner on a fake exec.

type Deps = Parameters<SessionRunnerFactory>[0];
export type Entry = "spawn" | "worker" | "resume" | "worker-resume";
export type Who = "engineer-1-3" | "engineer-11+" | "tl" | "em";
/** `Who`, and the Engineer of class 4-10 that only the effort cases use. */
export type EffortWho = Who | "engineer-4-10";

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
const CARD_OF: Record<EffortWho, string> = {
  "engineer-1-3": "A-1",
  "engineer-4-10": "A-3",
  "engineer-11+": "A-2",
  tl: "",
  em: "",
};
const CLASS_OF: Record<string, CardClass> = { "A-1": "1-3", "A-2": "11+", "A-3": "4-10" };
export const ID = "0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10";

class InstantClock extends FakeClock {
  override sleep(): Promise<void> {
    return Promise.resolve();
  }
}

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

/** What the fake systemctl and claude print; the unit is up once systemd-run was called. */
function stdoutOf(cmd: string, started: boolean): string {
  if (cmd === "systemctl") return started ? "active\n" : "inactive\n";
  return cmd === "claude" ? "1.0.0\n" : "";
}

export async function world(
  models: unknown,
  repoDir: string = tempDir(),
  git: CliDeps["git"] = () => NO_GIT,
  clock: Clock = new InstantClock(5_000),
  extraConfig: Record<string, unknown> = {},
) {
  const home = tempDir("devd-models-");
  mkdirSync(join(home, ".devd"));
  mkdirSync(join(home, ".claude"));
  const repo = { dir: realpathSync(repoDir) };
  writeRepoConfig(repo.dir);
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: A,
      connections: { one: connection },
      projects: { P: { repo: repo.dir, connection: "one" } },
      ...(models === undefined ? {} : { models }),
      ...extraConfig,
    }),
  );
  const tracker = new FakeTracker(STATES);
  for (const id of ["A-1", "A-2", "A-3"]) {
    // A-2 is a large card (11 criteria); the others are small. All are features.
    const n = id === "A-2" ? 11 : 1;
    const criteria = Array.from(
      { length: n },
      (_, i) => `C${i + 1} | kind: unit | assert: it works`,
    ).join("\n");
    tracker.put(id, "Todo", "C", `## Acceptance criteria\n\n${criteria}\n`);
  }
  // A caller that runs real git children passes a supervised clock; the launcher's start-up
  // polls skip their sleeps either way.
  const launcherClock = new InstantClock(5_000);
  const launches: RunRequest[] = [];
  /** Session ids for the next starts, used first; after them every start gets `ID`. */
  const nextIds: string[] = [];
  /** Set by a test to make the last unit read as stopped; the next launch starts it again. */
  const unit = { down: false };
  const withStore = <T>(fn: (s: Store) => T): T => {
    const s = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return fn(s.value);
    } finally {
      s.value.close();
    }
  };
  // Model/effort fixtures start with approved work cards.
  withStore((s) => {
    for (const [card, description] of tracker.descriptions) {
      s.saveCardText({
        card_id: LinearId.parse(card),
        connection: "one",
        title: "C",
        description,
        saved_at: clock.now(),
      });
      specPass(s, card, description);
    }
  });
  for (const [card, card_class] of Object.entries(CLASS_OF)) {
    withStore((s) =>
      s.insertCardIfMissing({
        card_id: CardId.parse(card),
        repo: repo.dir,
        card_class,
        spawn_time: null,
        merge_time: null,
        wall_time_ms: null,
        input_tokens: null,
        cache_read_tokens: null,
        cache_creation_tokens: null,
        output_tokens: null,
      }),
    );
  }

  /** `env` adds variables, such as a caller's session id; `underSshd` replaces the sshd check. */
  async function cli(
    argv: readonly string[],
    stdin = "",
    over: { env?: Record<string, string>; underSshd?: () => boolean } = {},
  ) {
    let err = "";
    let out = "";
    const deps: CliDeps = {
      clock,
      cwd: repo.dir,
      env: {
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        PATH: "/usr/bin:/bin",
        HOME: home,
        KEY: "k",
        ...over.env,
      },
      underSshd: over.underSshd,
      which: whichAll,
      probe: fakeProbe(),
      version: TEST_VERSION,
      preflightFailures: async () => [],
      worktreeGitTimeoutMs: 500,
      tracker: fakeFactory({ one: tracker }).factory,
      reviewer: () => {
        throw new Error("not used");
      },
      verifyResults: storedVerifyResults,
      runner: (d: Deps) =>
        createClaudeRunner({
          ...d,
          clock: launcherClock,
          newId: () => nextIds.shift() ?? ID,
          exec: async (req) => {
            if (req.cmd === "systemd-run") {
              launches.push(req);
              unit.down = false;
            }
            return ok(output(stdoutOf(req.cmd, launches.length > 0 && !unit.down)));
          },
        }),
      git,
      codeHost: () => {
        throw new Error("not used");
      },
      readStdin: async () => stdin,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
    };
    return { code: await main(argv, deps), err, out };
  }

  /** A stored, ended session of `who`, for the resume. */
  function seed(who: EffortWho) {
    const role = who === "tl" || who === "em" ? who : "engineer";
    const cwd = join(home, "wt");
    mkdirSync(cwd, { recursive: true });
    const row: NewSession = {
      session_id: ID,
      name: role === "em" ? "em" : role === "tl" ? "tl:P" : `eng:${CARD_OF[who]}`,
      role,
      card_id: role === "engineer" ? CARD_OF[who] : null,
      project: role === "em" ? null : "P",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd,
      status: "gone",
      started_at: 1_000,
    };
    withStore((s) => s.insertSession(row));
  }

  async function launch(entry: Entry, who: EffortWho) {
    const card = CARD_OF[who];
    switch (entry) {
      case "spawn":
        return cli(
          who === "tl"
            ? ["spawn", "tl", "--project", "P"]
            : who === "em"
              ? ["spawn", "em"]
              : ["spawn", "engineer", "--card", card],
        );
      case "worker":
        return cli(
          ["worker", "start"],
          JSON.stringify({
            attempt: "11111111-1111-4111-8111-111111111111",
            card,
            project: "P",
            repo_path: repo.dir,
            brief: "go",
            card_text: {
              connection: "one",
              title: "t",
              description: tracker.descriptions.get(card) ?? "d",
            },
          }),
        );
      case "resume":
        seed(who);
        return cli(["resume", ID]);
      case "worker-resume":
        seed(who);
        return cli(["worker", "resume"], JSON.stringify({ session_id: ID, message: "go" }));
    }
  }
  return { launch, launches, withStore, home, tracker, cli, unit, repo, nextIds };
}

/** The argv claude gets in the one systemd-run request. */
export function claudeArgv(launches: readonly RunRequest[]): string[] {
  expect(launches).toHaveLength(1);
  const args = launches[0]?.args ?? [];
  return args.slice(args.indexOf("claude") + 1);
}

export const A = "model-a";
export const C = "model-c";
export const D = "model-d";

/** The config the launch cases use: a model for the TL, a default and a feature model by size for the Engineer. */
const MODELS = {
  tl: "model-b",
  engineer: { default: "model-r", feature: { small: C, large: D } },
};

export const DENIED = [
  "--disallowedTools",
  "Bash(git push:*)",
  "Bash(gh pr create:*)",
  "Bash(gh pr merge:*)",
  "Bash(git config core.hooksPath:*)",
  "Artifact",
  "SendFeedback",
  "Workflow",
  "AskUserQuestion",
  "ScheduleWakeup",
  "ReportFindings",
  "ReadNotifications",
  "ListAgents",
  "Skill",
  "Agent",
];

/** The EM's deny list: the choice pop-up is one of its tools, so it is not denied. */
export const DENIED_EM = DENIED.filter((name) => name !== "AskUserQuestion" && name !== "Artifact");
export const LONG_LIVED = [
  "--effort",
  "medium",
  "--settings",
  '{"env":{"CLAUDE_CODE_EFFORT_LEVEL":"medium"}}',
  "--autocompact",
  "150000",
];
export const PERMISSIONS = [
  "--permission-mode",
  "bypassPermissions",
  "--allow-dangerously-skip-permissions",
];

/** Runs one launch with `MODELS` set and checks the model in the argv and in the stored segment. */
export async function expectModel(
  entry: Entry,
  who: Who,
  expected: string,
  repo?: { dir: string; git: CliDeps["git"]; clock: Clock },
): Promise<void> {
  const w = await world(MODELS, repo?.dir, repo?.git, repo?.clock);
  const res = await w.launch(entry, who);
  expect(res.err).toBe("");
  expect(res.code).toBe(0);
  const argv = claudeArgv(w.launches);
  expect(argv[argv.indexOf("--model") + 1]).toBe(expected);
  const segments = w.withStore((s) =>
    s.listSessions().flatMap((r) => s.listSegments(r.session_id)),
  );
  expect(segments.length).toBeGreaterThan(0);
  expect(segments.at(-1)?.model).toBe(expected);
}

/** The effort config the launch cases use: a level for the TL, a default and a feature model by size for the Engineer. */
export const EFFORT = {
  tl: "high",
  engineer: { default: "low", "1-3": "medium", "11+": "xhigh" },
};

/** Runs one launch with `EFFORT` set and checks the effort in the argv and in the stored segment. */
export async function expectEffort(
  entry: Entry,
  who: EffortWho,
  expected: string,
  repo?: { dir: string; git: CliDeps["git"]; clock: Clock },
): Promise<void> {
  const w = await world(undefined, repo?.dir, repo?.git, repo?.clock, { effort: EFFORT });
  const res = await w.launch(entry, who);
  expect(res.err).toBe("");
  expect(res.code).toBe(0);
  const argv = claudeArgv(w.launches);
  expect(argv[argv.indexOf("--effort") + 1]).toBe(expected);
  const segments = w.withStore((s) =>
    s.listSessions().flatMap((r) => s.listSegments(r.session_id)),
  );
  expect(segments.length).toBeGreaterThan(0);
  expect(segments.at(-1)?.effort).toBe(expected);
}
