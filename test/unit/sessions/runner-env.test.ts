import { afterEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import { FakeClock } from "../../../src/core/clock.ts";
import { devdHome } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import type { RunRequest } from "../../../src/core/run.ts";
import { probeSessionPath } from "../../../src/sessions/claude/worker-probe.ts";
import {
  type RunDirHelpers,
  type SessionSpec,
  sessionBaseEnv,
  sessionEnv,
} from "../../../src/sessions/runner.ts";
import { ran } from "../../helpers/fake-transport.ts";

const UID = 1001;
const RUN_DIR = `/run/user/${UID}`;

/** Host facts for uid 1001, with `/run/user/1001` present or not. */
function helpers(dirExists: boolean): RunDirHelpers {
  return { uid: () => UID, exists: (path) => dirExists && path === RUN_DIR };
}

const CALLER = { HOME: "/home/u", PATH: "/usr/bin" };

test("an absolute DevD state path reaches sessions without changing the login home", () => {
  const env = sessionBaseEnv({
    ...CALLER,
    DEVD_HOME: "/trial/state",
    PATH: "/usr/bin:/trial/state/bin",
    LINEAR_API_KEY: "private",
  });
  expect(env.HOME).toBe("/home/u");
  expect(devdHome(env)).toBe("/trial/state");
  expect(env.PATH).toBe("/trial/state/bin:/home/u/.local/bin:/usr/bin");
  expect(env.LINEAR_API_KEY).toBeUndefined();
});

test("a relative DevD state path cannot depend on the worker's checkout", () => {
  const env = sessionBaseEnv({ ...CALLER, DEVD_HOME: "relative" });
  expect(env.DEVD_HOME).toBeUndefined();
  expect(devdHome({ ...CALLER, DEVD_HOME: "relative" })).toBe("/home/u/.devd");
});

describe("sessionBaseEnv XDG_RUNTIME_DIR default", () => {
  test("adds the run directory of the uid when the caller has none and the directory exists", () => {
    expect(sessionBaseEnv(CALLER, helpers(true)).XDG_RUNTIME_DIR).toBe(RUN_DIR);
  });

  test("adds the run directory of the uid when the caller value is empty", () => {
    expect(sessionBaseEnv({ ...CALLER, XDG_RUNTIME_DIR: "" }, helpers(true)).XDG_RUNTIME_DIR).toBe(
      RUN_DIR,
    );
  });

  test("adds nothing when the directory is missing", () => {
    const unset = sessionBaseEnv(CALLER, helpers(false));
    expect("XDG_RUNTIME_DIR" in unset).toBe(false);
    const empty = sessionBaseEnv({ ...CALLER, XDG_RUNTIME_DIR: "" }, helpers(false));
    expect("XDG_RUNTIME_DIR" in empty).toBe(false);
  });

  test("adds nothing when HOME is not set", () => {
    const env = sessionBaseEnv({ PATH: "/usr/bin" }, helpers(true));
    expect("XDG_RUNTIME_DIR" in env).toBe(false);
  });

  test("keeps a caller value even when the run directory of the uid exists", () => {
    const env = sessionBaseEnv({ ...CALLER, XDG_RUNTIME_DIR: "/custom/run" }, helpers(true));
    expect(env.XDG_RUNTIME_DIR).toBe("/custom/run");
  });

  test("checks the directory of the injected uid", () => {
    const seen: string[] = [];
    sessionBaseEnv(CALLER, {
      uid: () => 42,
      exists: (path) => {
        seen.push(path);
        return false;
      },
    });
    expect(seen).toEqual(["/run/user/42"]);
  });
});

function spec(target: SessionSpec["target"], env: SessionSpec["env"]): SessionSpec {
  return {
    target,
    cwd: "/repo/.devd/worktrees/A-1",
    rolePromptFile: "/home/u/.devd/roles/role.md",
    firstMessage: "Start.",
    env,
    tools: { mcpServers: {}, allowedTools: [] },
  };
}

describe("sessionEnv worktree roots", () => {
  const engineer: SessionSpec["target"] = { role: "engineer", card: LinearId.parse("A-1") };
  test("a card of one repo gets DEVD_WORKTREE only", () => {
    const one = spec(engineer, CALLER);
    for (const s of [one, { ...one, worktrees: [one.cwd] }]) {
      const env = sessionEnv(s, "id", helpers(false));
      expect(env.DEVD_WORKTREE).toBe(one.cwd);
      expect("DEVD_WORKTREES" in env).toBe(false);
    }
  });

  test("a card of several repos gets every root as a JSON array; a caller value is dropped", () => {
    const base = spec(engineer, { ...CALLER, DEVD_WORKTREES: '["/caller"]' });
    const roots = [base.cwd, "/other/.devd/worktrees/A-1"];
    const env = sessionEnv({ ...base, worktrees: roots }, "id", helpers(false));
    expect(env.DEVD_WORKTREE).toBe(base.cwd);
    expect(env.DEVD_WORKTREES).toBe(JSON.stringify(roots));
    expect("DEVD_WORKTREES" in sessionEnv(base, "id", helpers(false))).toBe(false);
  });
});

describe("sessionEnv XDG_RUNTIME_DIR default", () => {
  const targets: [string, SessionSpec["target"]][] = [
    ["an Engineer", { role: "engineer", card: LinearId.parse("A-1") }],
    ["a TL", { role: "tl", project: "p1" }],
  ];
  for (const [name, target] of targets) {
    test(`carries the default for ${name} when the caller lacks it`, () => {
      expect(sessionEnv(spec(target, CALLER), "id", helpers(true)).XDG_RUNTIME_DIR).toBe(RUN_DIR);
    });
    test(`keeps the caller value for ${name}`, () => {
      const env = { ...CALLER, XDG_RUNTIME_DIR: "/custom/run" };
      expect(sessionEnv(spec(target, env), "id", helpers(true)).XDG_RUNTIME_DIR).toBe(
        "/custom/run",
      );
    });
  }
});

describe("doctor session probe", () => {
  const restore: (() => void)[] = [];
  afterEach(() => {
    for (const fn of restore.splice(0)) fn();
  });

  /** Runs the probe on a host whose uid is 1001 and where only `/run/user/1001` exists. */
  async function probeRequest(callerEnv: Record<string, string>): Promise<RunRequest> {
    const getuid = spyOn(process, "getuid").mockReturnValue(UID);
    const exists = spyOn(fs, "existsSync").mockImplementation((p) => p === RUN_DIR);
    restore.push(
      () => getuid.mockRestore(),
      () => exists.mockRestore(),
    );
    const clock = new FakeClock();
    let request: RunRequest | undefined;
    await probeSessionPath({
      clock,
      logger: new MemoryLogger(clock),
      env: callerEnv,
      nonce: () => "n",
      exec: async (req) => {
        request = req;
        return ran(0);
      },
    });
    if (request === undefined) throw new Error("the probe made no request");
    return request;
  }

  test("receives the default in its --setenv list and its env", async () => {
    const req = await probeRequest(CALLER);
    const names = (req.args ?? []).flatMap((a, i, all) => (all[i - 1] === "--setenv" ? [a] : []));
    expect(names).toContain("XDG_RUNTIME_DIR");
    expect(req.env?.XDG_RUNTIME_DIR).toBe(RUN_DIR);
  });

  test("passes a caller value through unchanged", async () => {
    const req = await probeRequest({ ...CALLER, XDG_RUNTIME_DIR: "/custom/run" });
    expect(req.env?.XDG_RUNTIME_DIR).toBe("/custom/run");
  });
});

describe("passedEnv and the handoff variables", () => {
  test("DEVD_HANDOFF_* variables of the caller are never passed", async () => {
    const mod = await import("../../../src/sessions/runner.ts");
    const env = {
      ...CALLER,
      DEVD_HANDOFF_SESSION_ID: "s",
      DEVD_HANDOFF_ROLE: "engineer",
      DEVD_HANDOFF_CARD: "A-1",
    };
    expect(mod.passedEnv(env)).toEqual(CALLER);
    const started = mod.sessionEnv(
      spec({ role: "engineer", card: LinearId.parse("A-1") }, env),
      "sid",
    );
    expect(Object.keys(started).filter((k) => k.startsWith("DEVD_HANDOFF_"))).toEqual([]);
  });
});
