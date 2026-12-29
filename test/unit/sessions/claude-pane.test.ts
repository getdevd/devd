import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import { parsePane, toolRunning } from "../../../src/sessions/claude/pane.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "5d0e8f3a-1b2c-4d5e-8f90-a1b2c3d4e5f6";
const REF = { sessionId: ID, name: "tl:p1", runtime: "claude", handle: "u" };
const CLI = 3002498;

/**
 * `ps -eo pid=,ppid=,pgid=,tpgid=,stat=` as a real session shows it (columns: pid, ppid,
 * pgid, tpgid, stat). The CLI is the pane's process, a group leader and the foreground
 * group of its tty. Its MCP server is a child in the CLI's own group. Claude Code's Bash
 * tool is a child shell in a session and group of its own with no tty (tpgid -1), with
 * `sleep` under it.
 */
const CLI_ROW = `${CLI} 3002497 ${CLI} ${CLI} Ssl+`;
const MCP_ROW = `3008665 ${CLI} ${CLI} ${CLI} S+`;
const MCP_CHILD_ROW = `3008670 3008665 ${CLI} ${CLI} S+`;
const TOOL_SHELL_ROW = `3006192 ${CLI} 3006192 -1 Ss`;
const TOOL_SLEEP_ROW = `3006193 3006192 3006192 -1 S`;
const OTHER_ROWS = "1 0 1 -1 Ss\n927 1 927 -1 Ss\n3002497 927 3002497 -1 Ss";

const ps = (...rows: string[]) => `${[OTHER_ROWS, ...rows].join("\n")}\n`;

describe("toolRunning reads a process list", () => {
  test("the CLI alone is no tool", () => {
    expect(toolRunning(ps(CLI_ROW), CLI)).toBe(false);
  });

  test("the CLI with a long-lived MCP server child, and its child, is no tool", () => {
    expect(toolRunning(ps(CLI_ROW, MCP_ROW, MCP_CHILD_ROW), CLI)).toBe(false);
  });

  test("a foreground shell running sleep under the CLI is a tool", () => {
    expect(toolRunning(ps(CLI_ROW, MCP_ROW, TOOL_SHELL_ROW, TOOL_SLEEP_ROW), CLI)).toBe(true);
  });

  test("the Codex CLI's long-lived helper in a group of its own is no tool", () => {
    // A live Codex session: the helper is a direct child of the CLI with a group of its own.
    const codex = `${CLI} 3002497 ${CLI} ${CLI} Ssl+ codex`;
    const helper = `3008665 ${CLI} 3008665 ${CLI} Sl codex-code-mode`;
    const tmux = "927 1 927 -1 Ss tmux: server";
    expect(toolRunning(ps(tmux, codex, helper), CLI, "codex")).toBe(false);
    // A tool Codex starts beside the helper still counts.
    const tool = `3006192 ${CLI} 3006192 -1 Ss codex-linux-san`;
    expect(toolRunning(ps(tmux, codex, helper, tool), CLI, "codex")).toBe(true);
    // The same name under a Claude session, or under a CLI that is not codex, is a tool.
    expect(toolRunning(ps(tmux, codex, helper), CLI, "claude")).toBe(true);
    expect(toolRunning(ps(tmux, CLI_ROW, helper), CLI, "codex")).toBe(true);
    // The same name under another parent is a tool: a foreground job, or a child of a tool.
    const fg = `${CLI} 3002497 ${CLI} 7000 Ssl+ codex`;
    const foreign = "3009000 3006192 7000 7000 S+ codex-code-mode";
    expect(toolRunning(ps(tmux, fg, foreign), CLI, "codex")).toBe(true);
    expect(toolRunning(ps(tmux, fg, helper, foreign), CLI, "codex")).toBe(true);
  });

  test("after that shell exits (a crashed tool) it is no tool again", () => {
    // The shell and its sleep are gone from the list; an orphaned sleep belongs to init.
    expect(toolRunning(ps(CLI_ROW, MCP_ROW), CLI)).toBe(false);
    expect(toolRunning(ps(CLI_ROW, MCP_ROW, "3006193 1 3006192 -1 S"), CLI)).toBe(false);
  });

  test("a live direct child of the CLI in a group of its own, with no tty, is a tool", () => {
    expect(toolRunning(ps(CLI_ROW, "3006192 3002498 3006192 -1 S"), CLI)).toBe(true);
  });

  test("a foreground job on the pane's tty is a tool though it is not a child of the CLI", () => {
    // A shell pane: the shell is the pane's process and a job holds the tty in a group of
    // its own, started under a wrapper that stays in the shell's group.
    const shell = `${CLI} 3002497 ${CLI} 7000 Ss`;
    const wrapper = `6999 ${CLI} ${CLI} 7000 S`;
    const job = "7001 6999 7000 7000 S+";
    expect(toolRunning(ps(shell, wrapper, job), CLI)).toBe(true);
    expect(toolRunning(ps(shell, wrapper, "7001 6999 7000 7000 Z"), CLI)).toBe(false);
    // The foreground group has no process left: nothing runs.
    expect(toolRunning(ps(shell, wrapper), CLI)).toBe(false);
  });

  test("a process that shares the CLI's group cannot be told from an MCP server and is no tool", () => {
    expect(toolRunning(ps(CLI_ROW, MCP_ROW, `3009000 3008665 ${CLI} ${CLI} S+`), CLI)).toBe(false);
  });

  test("a tool shell that has exited and is not yet reaped is no tool", () => {
    expect(toolRunning(ps(CLI_ROW, "3006192 3002498 3006192 -1 Z"), CLI)).toBe(false);
  });

  test("a process of another session is no tool of this one", () => {
    expect(toolRunning(ps(CLI_ROW, "4000000 927 4000000 -1 Ss"), CLI)).toBe(false);
  });

  test("a list without the pane's process, or with no rows, cannot be read", () => {
    expect(toolRunning(ps(MCP_ROW, TOOL_SHELL_ROW), CLI)).toBeNull();
    expect(toolRunning("", CLI)).toBeNull();
    expect(toolRunning("not a process list\n", CLI)).toBeNull();
  });
});

describe("parsePane reads the tmux format", () => {
  test("two numbers", () => {
    expect(parsePane("1792099258 3008602\n")).toEqual({ activityS: 1792099258, panePid: 3008602 });
  });
  test("anything else is null", () => {
    for (const bad of ["", "1792099258", "a b", "1 2 3", "-1 2", "no server running"])
      expect(parsePane(bad)).toBeNull();
  });
});

describe("claude session runner activity", () => {
  const NOW_S = 1_800_000_000;
  const out = (stdout: string, over: Partial<RunOutput> = {}): Result<RunOutput, RunError> =>
    ok({
      pid: 1,
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout,
      stderr: "",
      truncated: false,
      durationMs: 1,
      ...over,
    });

  function setup(
    tmux: Result<RunOutput, RunError>,
    procs: Result<RunOutput, RunError> = out(ps(CLI_ROW)),
    tmuxTakesMs = 0,
  ) {
    const home = tempDir();
    const clock = new FakeClock(NOW_S * 1000);
    const requests: RunRequest[] = [];
    const runner = createClaudeRunner({
      clock,
      logger: new MemoryLogger(clock),
      lockDir: join(home, "locks"),
      model: "claude-opus-5-5",
      env: { HOME: home },
      sandbox: { passed: false },
      exec: async (req) => {
        requests.push(req);
        if (req.cmd === "tmux") clock.advance(tmuxTakesMs);
        return req.cmd === "tmux" ? tmux : procs;
      },
    });
    return { runner, requests, clock };
  }

  test("the Codex helper is idle for a Codex session and busy for a Claude session", async () => {
    const list = ps(
      `${CLI} 3002497 ${CLI} ${CLI} Ssl+ codex`,
      `3008665 ${CLI} 3008665 ${CLI} Sl codex-code-mode`,
    );
    const tmux = out(`${NOW_S - 10} ${CLI}\n`);
    const codex = await setup(tmux, out(list)).runner.activity({ ...REF, runtime: "codex" });
    const claude = await setup(tmux, out(list)).runner.activity(REF);
    expect(codex).toEqual(ok({ quiet_s: 10, tool_running: false }));
    expect(claude).toEqual(ok({ quiet_s: 10, tool_running: true }));
  });

  test("asks the session's own tmux socket for the pane's last output and process", async () => {
    const s = setup(out(`${NOW_S - 301} ${CLI}\n`));
    expect(await s.runner.activity(REF)).toEqual(ok({ quiet_s: 301, tool_running: false }));
    expect(s.requests.map((r) => r.cmd)).toEqual(["tmux", "ps"]);
    expect(s.requests[0]?.args).toEqual([
      "-L",
      `devd-${ID}`,
      "display-message",
      "-p",
      "-t",
      `devd-${ID}`,
      "#{window_activity} #{pane_pid}",
    ]);
  });

  test("quiet is whole seconds by the injected clock, never negative", async () => {
    const s = setup(out(`${NOW_S - 300} ${CLI}\n`));
    s.clock.advance(999);
    expect(await s.runner.activity(REF)).toEqual(ok({ quiet_s: 300, tool_running: false }));
    const future = setup(out(`${NOW_S + 5} ${CLI}\n`));
    expect(await future.runner.activity(REF)).toEqual(ok({ quiet_s: 0, tool_running: false }));
  });

  test("a tool under the CLI reads true", async () => {
    const s = setup(
      out(`${NOW_S - 10} ${CLI}\n`),
      out(ps(CLI_ROW, MCP_ROW, TOOL_SHELL_ROW, TOOL_SLEEP_ROW)),
    );
    expect(await s.runner.activity(REF)).toEqual(ok({ quiet_s: 10, tool_running: true }));
  });

  test("a process list that fails or lacks the pane's process reads tool_running null", async () => {
    const bad: Result<RunOutput, RunError>[] = [
      out("", { exitCode: 1, stderr: "ps: failed" }),
      out("", { timedOut: true, exitCode: null }),
      out(ps(MCP_ROW)),
      // The list holds the CLI but was cut before the tool's rows.
      out(ps(CLI_ROW, MCP_ROW), { truncated: true }),
      err({ kind: "spawn-failed", executable: "ps", detail: "not found" }),
    ];
    for (const procs of bad) {
      const s = setup(out(`${NOW_S - 400} ${CLI}\n`), procs);
      expect(await s.runner.activity(REF)).toEqual(ok({ quiet_s: 400, tool_running: null }));
    }
  });

  test("a pane that tmux cannot show is an idle-failed error", async () => {
    const bad: Result<RunOutput, RunError>[] = [
      out("", { exitCode: 1, stderr: "no server running on the socket" }),
      out("", { timedOut: true, exitCode: null }),
      out("garbage\n"),
      err({ kind: "spawn-failed", executable: "tmux", detail: "not found" }),
    ];
    for (const tmux of bad) {
      const res = await setup(tmux).runner.activity(REF);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.kind).toBe("idle-failed");
    }
  });

  test("with a time limit, each read is ended within what is left of it", async () => {
    const pane = out(`${NOW_S - 10} ${CLI}\n`);
    const plain = setup(pane);
    await plain.runner.activity(REF);
    expect(plain.requests.map((r) => r.timeoutMs)).toEqual([10_000, 10_000]);
    // The pane read takes 1.5 s, so the process list gets the 2.5 s left of 4 s.
    const limited = setup(pane, out(ps(CLI_ROW)), 1_500);
    // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
    expect(await limited.runner.activity(REF, { timeoutMs: 4_000 })).toEqual(
      ok({ quiet_s: 11, tool_running: false }),
    );
    expect(limited.requests.map((r) => r.timeoutMs)).toEqual([4_000, 2_500]);
  });

  test("a pane read that uses up the time limit starts no process list", async () => {
    const s = setup(out(`${NOW_S - 10} ${CLI}\n`), out(ps(CLI_ROW)), 2_000);
    // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
    expect(await s.runner.activity(REF, { timeoutMs: 2_000 })).toEqual(
      ok({ quiet_s: 12, tool_running: null }),
    );
    expect(s.requests.map((r) => r.cmd)).toEqual(["tmux"]);
  });
});
