import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { EFFORT_LEVELS } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunRequest } from "../../../src/core/run.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { claudeLaunch } from "../../../src/sessions/claude/launch.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import type { SessionSpec, SessionTarget } from "../../../src/sessions/runner.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeProbe, TEST_VERSION, whichAll } from "../../helpers/preflight.ts";
import { NO_GIT } from "../../helpers/stub-runner.ts";
import { StubUnit } from "../../helpers/stub-unit.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10";
const TARGETS: readonly SessionTarget[] = [
  { role: "tl", project: "P" },
  { role: "em" },
  { role: "engineer", card: LinearId.parse("A-1") },
];

function specOf(target: SessionTarget): SessionSpec {
  return {
    target,
    cwd: "/w",
    rolePromptFile: "/role.md",
    firstMessage: "go",
    env: { HOME: "/h", PATH: "/usr/bin", XDG_RUNTIME_DIR: "/run/user/1000" },
    tools: { mcpServers: {}, allowedTools: [] },
  };
}

/** What a systemd-run plan carries about effort. */
function effortOf(plan: { args: readonly string[]; env?: Readonly<Record<string, string>> }) {
  const argv = plan.args.slice(plan.args.indexOf("claude") + 1);
  const value = (name: string) => {
    const i = argv.indexOf(name);
    return i < 0 ? undefined : argv[i + 1];
  };
  const settings = value("--settings");
  return {
    flag: value("--effort"),
    env: plan.env?.CLAUDE_CODE_EFFORT_LEVEL,
    settingsLevel:
      settings === undefined ? undefined : JSON.parse(settings).env?.CLAUDE_CODE_EFFORT_LEVEL,
  };
}

test("every effort level reaches the flag, the child env and the merged settings", () => {
  expect(EFFORT_LEVELS.length).toBeGreaterThan(0);
  for (const effort of EFFORT_LEVELS) {
    for (const target of TARGETS) {
      for (const resume of [false, true]) {
        const plan = claudeLaunch(specOf(target), { sessionId: ID, model: "m", effort, resume });
        expect(effortOf(plan)).toEqual({ flag: effort, env: effort, settingsLevel: effort });
      }
    }
  }
});

class InstantClock extends FakeClock {
  override sleep(): Promise<void> {
    return Promise.resolve();
  }
}

test("a changed effort.tl shows in the next tl start with no restart", async () => {
  const home = tempDir("devd-effort-");
  mkdirSync(join(home, ".devd"));
  mkdirSync(join(home, ".claude"));
  const dbPath = join(home, ".devd", "devd.db");
  const writeConfig = (tl: string) =>
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({
        claude_model: "claude-opus-5-5",
        connections: {
          one: {
            kind: "linear",
            workspace: "w",
            team: "A",
            api_key_env: "KEY",
            states: {
              ready: "Todo",
              in_progress: "In Progress",
              in_review: "In Review",
              done: "Done",
            },
          },
        },
        projects: { P: { repo: "/p", connection: "one" } },
        effort: { tl },
      }),
    );
  const states = ["Backlog", "Todo", "In Progress", "In Review", "Done"].map((name) => ({
    id: `s-${name}`,
    name,
  }));
  const { factory } = fakeFactory({ one: new FakeTracker(states) });
  const clock = new InstantClock(5_000);
  const launches: RunRequest[] = [];
  let runners = 0;
  const unit = new StubUnit();
  const start = async () => {
    const deps: CliDeps = {
      clock,
      env: { HOME: home, KEY: "k" },
      cwd: home,
      out: () => {},
      err: () => {},
      which: whichAll,
      probe: fakeProbe(),
      version: TEST_VERSION,
      preflightFailures: async () => [],
      tracker: factory,
      reviewer: () => {
        throw new Error("not used");
      },
      verifyResults: storedVerifyResults,
      runner: (d) => {
        runners += 1;
        return createClaudeRunner({
          ...d,
          exec: async (req) => {
            if (req.cmd === "systemd-run") launches.push(req);
            return ok(unit.answer(req));
          },
        });
      },
      git: () => NO_GIT,
      codeHost: () => {
        throw new Error("not used");
      },
      readStdin: async () => "",
    };
    return main(["spawn", "tl", "--project", "P"], deps);
  };
  const seen: ReturnType<typeof effortOf>[] = [];
  for (const level of ["low", "high"]) {
    writeConfig(level);
    launches.length = 0;
    expect(await start()).toBe(0);
    expect(launches).toHaveLength(1);
    const [req] = launches;
    if (req === undefined) throw new Error("no launch");
    expect(req.args?.includes("--session-id")).toBe(true);
    expect(req.args?.includes("--resume")).toBe(false);
    seen.push(effortOf({ args: req.args ?? [], ...(req.env ? { env: req.env } : {}) }));
    // The first session has ended again by the time of the next start.
    const db = new Database(dbPath);
    db.query("UPDATE sessions SET status = 'gone'").run();
    db.close();
  }
  expect(runners).toBe(2);
  expect(seen).toEqual([
    { flag: "low", env: "low", settingsLevel: "low" },
    { flag: "high", env: "high", settingsLevel: "high" },
  ]);
});
