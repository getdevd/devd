import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import type { SessionRef } from "../../../src/sessions/runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const FIXTURE = [
  "11 node /x/claude HOME=/Users/u DEVD_SESSION_ID=abc",
  "12 wait 9 DEVD_SESSION_ID=abc PATH=/bin",
  "21 node /x/claude DEVD_SESSION_ID=def",
  "31 grep DEVD_SESSION_ID=zzz HOME=/x DEVD_SESSION_ID=abc",
].join("\n");

const REF: SessionRef = {
  sessionId: "abc",
  name: "eng:A-1",
  runtime: "claude",
  handle: "devd-abc",
};

const reply = (
  stdout: string,
  exitCode: number | null = 0,
  extra: { timedOut?: boolean; stderr?: string } = {},
): Result<RunOutput, RunError> =>
  ok({
    pid: 1,
    exitCode,
    signal: null,
    timedOut: extra.timedOut ?? false,
    stdout,
    stderr: extra.stderr ?? "",
    truncated: false,
    durationMs: 1,
  });

type Scenario = { ps: Result<RunOutput, RunError>; tmux: Result<RunOutput, RunError> };

async function setup(s: Partial<Scenario> = {}) {
  const mod = await import("../../../src/sessions/macos/runner.ts").catch(() => null);
  expect(mod?.createMacosRunner).toBeDefined();
  if (mod === null) throw new Error("the macOS runner is missing");
  const clock = new FakeClock(0);
  const killed: number[] = [];
  const cmds: string[] = [];
  const runner = mod.createMacosRunner({
    clock,
    logger: new MemoryLogger(clock),
    lockDir: join(tempDir(), "locks"),
    model: "claude-opus-5-5",
    env: { HOME: "/Users/u" },
    exec: async (req: RunRequest) => {
      cmds.push(`${req.cmd} ${req.args?.[2] ?? ""}`.trim());
      if (req.cmd === "ps") return s.ps ?? reply(FIXTURE);
      // These tests have no tmux tree: the server pid read finds no server.
      if (req.args?.[2] === "display-message")
        return reply("", 1, { stderr: "no server running on /var/sock" });
      return s.tmux ?? reply("");
    },
    kill: (pid: number) => {
      killed.push(pid);
    },
  });
  return { runner, killed, cmds };
}

const scan = async () => {
  const mod = await import("../../../src/sessions/macos/ps-scan.ts").catch(() => null);
  expect(mod?.machineSessions).toBeDefined();
  expect(mod?.sessionPids).toBeDefined();
  if (mod === null) throw new Error("ps-scan is missing");
  const clock = new FakeClock(0);
  return (stdout: Result<RunOutput, RunError>) => {
    const deps = {
      clock,
      logger: new MemoryLogger(clock),
      exec: async () => stdout,
    };
    return { deps, mod };
  };
};

describe("machine sessions", () => {
  test("lists each session once with its pids in pid order", async () => {
    const s = await setup();
    const res = await s.runner.machineSessions();
    expect(res.ok && res.value.map((x) => x.sessionId).sort()).toEqual(["abc", "def"]);
    const { deps, mod } = (await scan())(reply(FIXTURE));
    const pids = await mod.sessionPids(deps, "abc");
    expect(pids).toEqual(ok([11, 12, 31]));
    expect(await mod.sessionPids(deps, "def")).toEqual(ok([21]));
  });

  test("the last whole token wins; a token inside a word counts for nothing", async () => {
    const { deps, mod } = (await scan())(
      reply("41 grep DEVD_SESSION_ID=zzz\n51 echo XDEVD_SESSION_ID=qqq\n"),
    );
    expect(await mod.sessionPids(deps, "zzz")).toEqual(ok([41]));
    expect(await mod.sessionPids(deps, "qqq")).toEqual(ok([]));
    const all = await mod.machineSessions(deps);
    expect(all).toEqual(ok([{ sessionId: "zzz", name: null }]));
  });
});

describe("ps failure", () => {
  test("exit 1 is an error", async () => {
    const s = await setup({ ps: reply("", 1, { stderr: "ps: bad" }) });
    const res = await s.runner.machineSessions();
    expect(res.ok).toBe(false);
  });

  test("a timeout is an error", async () => {
    const s = await setup({ ps: reply("", null, { timedOut: true }) });
    expect((await s.runner.machineSessions()).ok).toBe(false);
  });

  test("a spawn failure is an error", async () => {
    const s = await setup({
      ps: err({ kind: "spawn-failed", executable: "ps", detail: "ENOENT" }),
    });
    expect((await s.runner.machineSessions()).ok).toBe(false);
  });

  test("empty stdout with exit 0 is an empty list, not an error", async () => {
    const s = await setup({ ps: reply("") });
    expect(await s.runner.machineSessions()).toEqual(ok([]));
  });
});

describe("session pids", () => {
  test("stop kills the pids of the session and no other", async () => {
    const s = await setup();
    expect(await s.runner.stop(REF)).toEqual(ok("stopped"));
    expect(s.killed).toEqual([11, 12, 31]);
    expect(s.killed).not.toContain(21);
  });
});

describe("sweep", () => {
  test("kills nothing while the session runs", async () => {
    const s = await setup({ tmux: reply("", 0) });
    expect(await s.runner.sweep?.(REF)).toEqual(ok(0));
    expect(s.killed).toEqual([]);
    expect(s.cmds).toEqual(["tmux has-session"]);
  });

  test("kills the pids of a stopped session and spares another session", async () => {
    const s = await setup({
      tmux: reply("", 1, { stderr: "no server running on /var/sock" }),
    });
    expect(await s.runner.sweep?.(REF)).toEqual(ok(3));
    expect(s.killed).toEqual([11, 12, 31]);
    expect(s.killed).not.toContain(21);
  });
});

describe("sweep errors", () => {
  test("a failed has-session kills nothing", async () => {
    const s = await setup({ tmux: reply("", 2, { stderr: "boom" }) });
    const res = await s.runner.sweep?.(REF);
    expect(res?.ok).toBe(false);
    expect(s.killed).toEqual([]);
  });

  test("a failed ps kills nothing in sweep", async () => {
    const s = await setup({
      tmux: reply("", 1, { stderr: "no server running on /var/sock" }),
      ps: reply("", 1),
    });
    const res = await s.runner.sweep?.(REF);
    expect(res?.ok).toBe(false);
    expect(s.killed).toEqual([]);
  });

  test("a failed has-session kills nothing in stop", async () => {
    const s = await setup({ tmux: reply("", 2, { stderr: "boom" }) });
    const res = await s.runner.stop(REF);
    expect(res.ok).toBe(false);
    expect(s.killed).toEqual([]);
    expect(s.cmds).toEqual(["tmux has-session"]);
  });

  test("a failed ps kills nothing in stop and kill-server does not run", async () => {
    const s = await setup({ ps: reply("", 1) });
    const res = await s.runner.stop(REF);
    expect(res.ok).toBe(false);
    expect(s.killed).toEqual([]);
    expect(s.cmds).not.toContain("tmux kill-server");
  });
});
