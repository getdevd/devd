import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_SET_KEYS } from "../../../src/cli/config.ts";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunRequest } from "../../../src/core/run.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import type {
  SessionRunnerFactory,
  SessionSpec,
  SessionTarget,
} from "../../../src/sessions/runner.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { run } from "../../helpers/hq-world.ts";
import { fakeProbe, TEST_VERSION, whichAll } from "../../helpers/preflight.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { NO_GIT } from "../../helpers/stub-runner.ts";
import { StubUnit } from "../../helpers/stub-unit.ts";
import { tempDir } from "../../helpers/tmp.ts";

type SessionFactoryDeps = Parameters<SessionRunnerFactory>[0];
/** Loaded inside the tests, so a base without the constant fails by assertion. */
async function levels(): Promise<readonly string[]> {
  const mod = await import("../../../src/core/config.ts");
  expect(mod.EFFORT_LEVELS).toBeDefined();
  return mod.EFFORT_LEVELS ?? [];
}

async function settingsWith() {
  const mod = await import("../../../src/sessions/claude/launch.ts");
  expect(mod.withEffortSettings).toBeDefined();
  return mod.withEffortSettings;
}

const ID = "0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10";
type Role = Exclude<SessionTarget["role"], "planner" | "operator" | "retro">;
const ROLES: readonly Role[] = ["tl", "em", "engineer"];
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

/** What the parent env may hold; the launch must leave ALWAYS_ENABLE as it is, set or absent. */
type Inherit = {
  readonly CLAUDE_CODE_EFFORT_LEVEL?: string;
  readonly CLAUDE_CODE_ALWAYS_ENABLE_EFFORT?: string;
};
const INHERIT_SET: Inherit = {
  CLAUDE_CODE_EFFORT_LEVEL: "high",
  CLAUDE_CODE_ALWAYS_ENABLE_EFFORT: "1",
};
const INHERIT_ABSENT: Inherit = {};
const VARIANTS: readonly [string, Inherit][] = [
  ["inherited high and ALWAYS_ENABLE=1", INHERIT_SET],
  ["nothing inherited", INHERIT_ABSENT],
];

/** The tl and em default; the others have none. */
const DEFAULT: Record<Role, string | undefined> = {
  tl: "medium",
  em: "medium",
  engineer: undefined,
};

/** A clock whose sleeps end at once, so the runner's start-up polls do not wait. */
class InstantClock extends FakeClock {
  override sleep(): Promise<void> {
    return Promise.resolve();
  }
}

const TARGETS: Record<Role, SessionTarget> = {
  tl: { role: "tl", project: "P" },
  em: { role: "em" },
  engineer: { role: "engineer", card: LinearId.parse("A-1") },
};

const SPAWN_ARGS: Record<Role, string[]> = {
  tl: ["spawn", "tl", "--project", "P"],
  em: ["spawn", "em"],
  engineer: ["spawn", "engineer", "--card", "A-1"],
};

type Path = "local start" | "local resume" | "remote start" | "remote resume";
const PATHS: readonly Path[] = ["local start", "local resume", "remote start", "remote resume"];

function rowOf(role: Role): NewSession {
  return {
    session_id: ID,
    name: role === "em" ? "em" : role === "tl" ? "tl:P" : "eng:A-1",
    role,
    card_id: role === "engineer" ? "A-1" : null,
    project: role === "em" ? null : "P",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/w",
    status: "gone",
    started_at: 1_000,
  };
}

/** A home with a config, a store with one row of `role`, and a CLI whose runner factory records its deps. */
function world(role: Role, effort?: unknown, inherit: Inherit = INHERIT_SET) {
  const home = tempDir("devd-effort-");
  mkdirSync(join(home, ".devd"));
  const configPath = join(home, ".devd", "config.json");
  const writeConfig = (e: unknown) =>
    writeFileSync(
      configPath,
      JSON.stringify({
        claude_model: "claude-opus-5-5",
        connections: { one: connection },
        projects: { P: { repo: "/p", connection: "one" } },
        ...(e === undefined ? {} : { effort: e }),
      }),
    );
  writeConfig(effort);
  const tracker = new FakeTracker(STATES);
  tracker.put("A-1", "Todo", "C", "## Acceptance criteria\n\nC1 | kind: unit | assert: it works\n");
  tracker.put("A-2", "Backlog", "D");
  const { factory } = fakeFactory({ one: tracker });
  const clock = new InstantClock(5_000);
  const built: SessionFactoryDeps[] = [];
  /** Every systemd-run the real runner was asked to make. */
  const launches: RunRequest[] = [];
  const unit = new StubUnit();
  const realRunner = (d: SessionFactoryDeps) =>
    createClaudeRunner({
      ...d,
      exec: async (req) => {
        if (req.cmd === "systemd-run") launches.push(req);
        return ok(unit.answer(req));
      },
    });
  const open = () => {
    const s = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!s.ok) throw new Error(s.error.kind);
    return s.value;
  };
  const withStore = <T>(fn: (s: Store) => T): T => {
    const s = open();
    try {
      return fn(s);
    } finally {
      s.close();
    }
  };
  mkdirSync(join(home, "wt"));
  withStore((s) => {
    s.insertSession({ ...rowOf(role), cwd: join(home, "wt") });
    seedSpecState(s, "A-1", "PASS", tracker.descriptions.get("A-1"), "C");
  });

  async function run(argv: readonly string[], stdin = "") {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, KEY: "k", ...inherit },
      cwd: home,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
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
        built.push(d);
        return realRunner(d);
      },
      git: () => NO_GIT,
      codeHost: () => {
        throw new Error("not used");
      },
      readStdin: async () => stdin,
    };
    const code = await main(argv, deps);
    return { code, out, err };
  }

  /** Runs the launch of `path` for `role`. */
  function through(path: Path) {
    switch (path) {
      case "local start":
        return run(SPAWN_ARGS[role]);
      case "local resume":
        return run(["resume", ID]);
      case "remote start":
        return run(
          ["worker", "start"],
          JSON.stringify({
            attempt: "11111111-1111-4111-8111-111111111111",
            card: "A-1",
            project: "P",
            repo_path: home,
            brief: "go",
            card_text: { connection: "one", title: "t", description: "d" },
          }),
        );
      case "remote resume":
        return run(["worker", "resume"], JSON.stringify({ session_id: ID, message: "go" }));
    }
  }

  mkdirSync(join(home, ".claude"));

  /** A direct start of `target` through the real runner built from the deps the CLI gave. */
  async function startDirect(target: Role) {
    const d = built[0];
    expect(d).toBeDefined();
    if (d === undefined) throw new Error("the CLI built no runner");
    const res = await realRunner(d).start(specOf(target, inherit, home));
    expect(res.ok).toBe(true);
  }

  /** Marks the row gone again, as when the process ends. */
  function endSession() {
    const db = new Database(join(home, ".devd", "devd.db"));
    db.query("UPDATE sessions SET status = 'gone' WHERE session_id = $id").run({ $id: ID });
    db.close();
  }

  return {
    endSession,
    home,
    built,
    launches,
    run,
    through,
    withStore,
    writeConfig,
    clock,
    startDirect,
  };
}

function specOf(role: Role, inherit: Inherit, home: string): SessionSpec {
  return {
    target: TARGETS[role],
    cwd: join(home, "wt"),
    rolePromptFile: join(home, "role.md"),
    firstMessage: "go",
    env: { HOME: home, PATH: "/usr/bin", XDG_RUNTIME_DIR: "/run/user/1000", ...inherit },
    tools: { mcpServers: {}, allowedTools: [] },
  };
}

/** What a systemd-run request carries about effort. */
function effortOf(req: RunRequest | undefined) {
  expect(req).toBeDefined();
  const args = req?.args ?? [];
  const argv = args.slice(args.indexOf("claude") + 1);
  const value = (name: string) => {
    const i = argv.indexOf(name);
    return i < 0 ? undefined : argv[i + 1];
  };
  const settings = value("--settings");
  return {
    flag: value("--effort"),
    env: req?.env?.CLAUDE_CODE_EFFORT_LEVEL,
    always: req?.env?.CLAUDE_CODE_ALWAYS_ENABLE_EFFORT,
    settingsLevel:
      settings === undefined ? undefined : JSON.parse(settings).env?.CLAUDE_CODE_EFFORT_LEVEL,
  };
}

/** Runs `path` and returns the effort of the launch it made. */
async function observe(w: ReturnType<typeof world>, path: Path) {
  const res = await w.through(path);
  expect(res.err).toBe("");
  expect(res.code).toBe(0);
  expect(w.launches).toHaveLength(1);
  return effortOf(w.launches[0]);
}

/**
 * The cases this file runs. An Engineer start makes a git worktree, and only an Engineer
 * starts through a worker, so both are in test/integration/sessions/launch-effort-engineer.test.ts.
 */
const applies = (path: Path, role: Role) =>
  path.endsWith("resume") || (path === "local start" && role !== "engineer");

const CASES = PATHS.flatMap((path) =>
  ROLES.filter((role) => applies(path, role)).map((role) => ({ path, role })),
);

describe("effort in the launch, for every role and path", () => {
  for (const [variant, inherit] of VARIANTS) {
    for (const { path, role } of CASES) {
      const inheritedLevel = inherit.CLAUDE_CODE_EFFORT_LEVEL;
      const label = `${path}, ${variant}: ${role}`;

      test(`${label} set to low shows low in the flag, the env and the settings`, async () => {
        const w = world(role, { [role]: "low" }, inherit);
        expect(await observe(w, path)).toEqual({
          flag: "low",
          env: "low",
          always: inherit.CLAUDE_CODE_ALWAYS_ENABLE_EFFORT,
          settingsLevel: "low",
        });
        // The other roles keep their own value: start each of them from the same deps.
        for (const other of ROLES.filter((r) => r !== role)) {
          w.launches.length = 0;
          await w.startDirect(other);
          const got = effortOf(w.launches[0]);
          expect(got.flag).toBe(DEFAULT[other]);
          expect(got.settingsLevel).toBe(DEFAULT[other]);
          expect(got.env).toBe(DEFAULT[other] ?? inheritedLevel);
        }
      });

      test(`${label} with no key gets its default`, async () => {
        const w = world(role, undefined, inherit);
        expect(await observe(w, path)).toEqual({
          flag: DEFAULT[role],
          env: DEFAULT[role] ?? inheritedLevel,
          always: inherit.CLAUDE_CODE_ALWAYS_ENABLE_EFFORT,
          settingsLevel: DEFAULT[role],
        });
      });
    }
  }

  for (const { path, role } of CASES) {
    test(`${path}: a bad stored value for ${role} refuses and starts nothing`, async () => {
      const w = world(role, { [role]: "ultra" });
      const before = w.withStore((s) => s.listSessions());
      const res = await w.through(path);
      expect(res.code).not.toBe(0);
      const text = res.err + res.out;
      expect(text).toContain(`effort.${role}`);
      expect(text).toContain((await levels()).join(", "));
      expect(w.built).toHaveLength(0);
      expect(w.launches).toHaveLength(0);
      // No new record, and the existing record is unchanged.
      expect(w.withStore((s) => s.listSessions())).toEqual(before);
    });
  }
});

describe("effort is read at each launch", () => {
  test("a changed key changes the next resume with no new process", async () => {
    const w = world("tl", { tl: "low" });
    const seen: (string | undefined)[] = [];
    const resumeAs = async (path: Path) => {
      w.launches.length = 0;
      // The last resume left the row running; the session has ended again by now.
      w.endSession();
      expect((await w.through(path)).code).toBe(0);
      seen.push(effortOf(w.launches[0]).flag);
    };
    await resumeAs("local resume");
    w.writeConfig({ tl: "max" });
    await resumeAs("local resume");
    w.writeConfig(undefined);
    await resumeAs("remote resume");
    expect(seen).toEqual(["low", "max", "medium"]);
  });
});

describe("devd config set effort.<role>", () => {
  test("every role has a key", () => {
    expect(CONFIG_SET_KEYS.map((k) => k.key)).toEqual(
      expect.arrayContaining(ROLES.map((r) => `effort.${r}`)),
    );
  });

  test.each(ROLES)(
    "rejects a value outside EFFORT_LEVELS for %p, accepts each level",
    async (role) => {
      const w = world(role);
      const EM_ID = "ffffffff-ffff-4fff-8fff-ffffffffffff";
      w.withStore((s) =>
        s.insertSession({
          ...rowOf("em"),
          session_id: EM_ID,
          status: "running",
        }),
      );
      const env = { DEVD_ROLE: "em", DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: EM_ID };
      const set = (value: string) =>
        run(["config", "set", `effort.${role}`, value], { home: w.home, clock: w.clock, env });
      const bad = await set("ultra");
      expect(bad.code).not.toBe(0);
      expect(bad.err).toContain((await levels()).join(", "));
      const good = await set("xhigh");
      expect(good.code).toBe(0);
      const loaded = loadConfig(join(w.home, ".devd", "config.json"));
      expect(loaded.ok && loaded.value.effort?.[role]).toBe("xhigh");
    },
  );
});

describe("withEffortSettings", () => {
  test("keeps unrelated keys and env entries and replaces only the effort entry", async () => {
    const withEffortSettings = await settingsWith();
    const merged = withEffortSettings(
      {
        model: "x",
        permissions: { allow: ["a"] },
        env: { KEEP: "1", CLAUDE_CODE_EFFORT_LEVEL: "high" },
      },
      "low",
    );
    expect(merged).toEqual({
      model: "x",
      permissions: { allow: ["a"] },
      env: { KEEP: "1", CLAUDE_CODE_EFFORT_LEVEL: "low" },
    });
  });

  test("adds an env block when there is none, and ignores an env that is not an object", async () => {
    const withEffortSettings = await settingsWith();
    expect(withEffortSettings({ a: 1 }, "medium")).toEqual({
      a: 1,
      env: { CLAUDE_CODE_EFFORT_LEVEL: "medium" },
    });
    expect(withEffortSettings({ env: "bad" }, "max")).toEqual({
      env: { CLAUDE_CODE_EFFORT_LEVEL: "max" },
    });
  });
});

test("the validator takes exactly the levels the launcher takes", async () => {
  const all = await levels();
  expect(all.length).toBeGreaterThan(0);
  const accepted = all.filter((level) => {
    const path = join(tempDir(), "config.json");
    writeFileSync(path, JSON.stringify({ effort: { tl: level } }));
    return loadConfig(path).ok;
  });
  expect(accepted).toEqual([...all]);
});
