import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunOutput, RunRequest } from "../../../src/core/run.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import type { SessionSpec } from "../../../src/sessions/runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "5d0e8f3a-1b2c-4d5e-8f90-a1b2c3d4e5f6";
const DEFAULT_SLEEPS = [1000, 1000, 1000];

function output(stdout: string): RunOutput {
  return {
    pid: 1,
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout,
    stderr: "",
    truncated: false,
    durationMs: 1,
  };
}

/** Starts a session; `states` are the answers of the status polls, then "active". */
async function start(
  runnerEnv: Record<string, string>,
  states: string[] = [],
  processEnv: Record<string, string> = {},
) {
  const home = tempDir();
  mkdirSync(join(home, ".claude"));
  const clock = new FakeClock(1_000);
  const sleeps: number[] = [];
  const order: string[] = [];
  const statusTimeouts: (number | undefined)[] = [];
  const realSleep = clock.sleep.bind(clock);
  clock.sleep = (ms: number) => {
    sleeps.push(ms);
    order.push("sleep");
    return realSleep(ms);
  };
  const logger = new MemoryLogger(clock);
  let statusCalls = 0;
  const queue = [...states];
  const exec = async (req: RunRequest) => {
    if (req.cmd === "claude") return ok(output("1.0.0\n"));
    if (req.cmd !== "systemctl" || (req.args ?? []).includes("set-property")) return ok(output(""));
    statusCalls++;
    order.push("status");
    statusTimeouts.push(req.timeoutMs);
    return ok(output(`${queue.shift() ?? "active"}\n`));
  };
  const before = process.env.DEVD_STARTUP_POLL_MS;
  for (const [k, v] of Object.entries(processEnv)) process.env[k] = v;
  try {
    const runner = createClaudeRunner({
      clock,
      logger,
      lockDir: join(home, "locks"),
      model: "claude-opus-5-5",
      env: { HOME: home, XDG_RUNTIME_DIR: "/run/user/1000", ...runnerEnv },
      newId: () => ID,
      sandbox: { passed: false },
      exec,
    });
    const spec: SessionSpec = {
      target: { role: "engineer", card: LinearId.parse("A-1") },
      cwd: join(home, "wt"),
      rolePromptFile: join(home, "role.md"),
      firstMessage: "go",
      env: { HOME: home, PATH: "/usr/bin", XDG_RUNTIME_DIR: "/run/user/1000" },
      tools: { mcpServers: {}, allowedTools: [] },
    };
    const res = await runner.start(spec);
    const warns = logger.lines
      .filter((e) => "text" in e && String(e.text).startsWith("DEVD_STARTUP_POLL_MS"))
      .map((e) => ({ level: "level" in e ? e.level : undefined, text: "text" in e ? e.text : "" }));
    return { res, sleeps, statusCalls, warns, order, statusTimeouts };
  } finally {
    if (before === undefined) delete process.env.DEVD_STARTUP_POLL_MS;
    else process.env.DEVD_STARTUP_POLL_MS = before;
  }
}

describe("startup poll interval", () => {
  test("is 1000 ms when the hook is unset", async () => {
    const r = await start({});
    expect(r.res.ok).toBe(true);
    expect(r.statusCalls).toBe(3);
    expect(r.sleeps).toEqual(DEFAULT_SLEEPS);
    expect(r.order).toEqual(["sleep", "status", "sleep", "status", "sleep", "status"]);
    expect(r.statusTimeouts).toEqual([2000, 2000, 2000]);
    expect(r.warns).toEqual([]);
  });

  test("is the hook value when the runner env holds it", async () => {
    const r = await start({ DEVD_STARTUP_POLL_MS: "50" });
    expect(r.res.ok).toBe(true);
    expect(r.statusCalls).toBe(3);
    expect(r.sleeps).toEqual([50, 50, 50]);
    expect(r.order).toEqual(["sleep", "status", "sleep", "status", "sleep", "status"]);
    expect(r.statusTimeouts).toEqual([2000, 2000, 2000]);
  });

  test("reads the runner env, not the process env", async () => {
    const both = await start({ DEVD_STARTUP_POLL_MS: "50" }, [], { DEVD_STARTUP_POLL_MS: "700" });
    expect(both.sleeps).toEqual([50, 50, 50]);
    const only = await start({}, [], { DEVD_STARTUP_POLL_MS: "700" });
    expect(only.sleeps).toEqual(DEFAULT_SLEEPS);
  });

  test("a unit that stops at once fails the start after 1 poll", async () => {
    const r = await start({ DEVD_STARTUP_POLL_MS: "50" }, ["inactive"]);
    expect(r.res.ok).toBe(false);
    expect(r.statusCalls).toBe(1);
    expect(r.sleeps).toEqual([50]);
    expect(r.order).toEqual(["sleep", "status"]);
    expect(r.statusTimeouts).toEqual([2000]);
  });

  test("a unit that stops at the second poll fails after 2 polls", async () => {
    const r = await start({ DEVD_STARTUP_POLL_MS: "50" }, ["active", "inactive"]);
    expect(r.res.ok).toBe(false);
    expect(r.statusCalls).toBe(2);
    expect(r.sleeps).toEqual([50, 50]);
    expect(r.order).toEqual(["sleep", "status", "sleep", "status"]);
    expect(r.statusTimeouts).toEqual([2000, 2000]);
  });

  test("a unit that stops at the third poll fails after 3 polls", async () => {
    const r = await start({ DEVD_STARTUP_POLL_MS: "50" }, ["active", "active", "inactive"]);
    expect(r.res.ok).toBe(false);
    expect(r.statusCalls).toBe(3);
    expect(r.sleeps).toEqual([50, 50, 50]);
    expect(r.order).toEqual(["sleep", "status", "sleep", "status", "sleep", "status"]);
    expect(r.statusTimeouts).toEqual([2000, 2000, 2000]);
  });

  describe("a value that is not a whole number from 10 to 1000", () => {
    for (const bad of ["0", "-1", "9", "1001", "1.5", "abc", ""]) {
      test(`${JSON.stringify(bad)} is ignored with a warning`, async () => {
        const r = await start({ DEVD_STARTUP_POLL_MS: bad });
        expect(r.res.ok).toBe(true);
        expect(r.sleeps).toEqual(DEFAULT_SLEEPS);
        expect(r.warns).toEqual([{ level: "warn", text: `DEVD_STARTUP_POLL_MS "${bad}" ignored` }]);
      });
    }

    for (const good of ["10", "1000"]) {
      test(`${good} is accepted`, async () => {
        const r = await start({ DEVD_STARTUP_POLL_MS: good });
        expect(r.sleeps).toEqual([Number(good), Number(good), Number(good)]);
        expect(r.warns).toEqual([]);
      });
    }
  });
});
