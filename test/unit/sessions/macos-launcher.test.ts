import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import type { SessionRef, SessionSpec } from "../../../src/sessions/runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10";
const REF: SessionRef = { sessionId: ID, name: "eng:A-1", runtime: "claude", handle: `devd-${ID}` };
const SPEC: SessionSpec = {
  target: { role: "engineer", card: LinearId.parse("A-1") },
  cwd: "/repo",
  rolePromptFile: "/home/u/engineer.md",
  firstMessage: "Start card A-1.",
  sessionId: ID,
  env: { HOME: "/Users/u" },
  tools: { mcpServers: {}, allowedTools: [] },
};
const CREDENTIALS = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "DEVD_VERIFIER_STAGING_SECRET_FILE",
  "DEVD_VERIFIER_STAGING_PROOF_TOOLS",
];

const reply = (stdout: string, exitCode = 0): Result<RunOutput, RunError> =>
  ok({
    pid: 1,
    exitCode,
    signal: null,
    timedOut: false,
    stdout,
    stderr: "",
    truncated: false,
    durationMs: 1,
  });

describe("launcher", () => {
  test("registers the pid before it execs claude", async () => {
    const mod = await import("../../../src/sessions/macos/launch.ts").catch(() => null);
    expect(mod?.macosLaunch).toBeDefined();
    if (mod === undefined || mod === null) throw new Error("macosLaunch is missing");
    const plan = mod.macosLaunch(SPEC, {
      sessionId: ID,
      model: "claude-opus-5-5",
      membersPath: "/locks/members-x",
    });
    const at = plan.args.indexOf("devd-register") - 2;
    const script = plan.args[at + 1] ?? "";
    expect(plan.args[at - 1]).toBe("sh");
    expect(plan.args[at + 3]).toBe("/locks/members-x");
    const unsets = [...CREDENTIALS, "TMUX", "TMUX_PANE"].map((n) => `-u ${n}`).join(" ");
    const exec = `exec env ${unsets} claude "$@"`;
    expect(script).toContain(exec);
    const write = script.indexOf('>> "$1"');
    expect(write).toBeGreaterThan(-1);
    expect(write).toBeLessThan(script.indexOf(exec));
    expect(script).not.toContain(";");
    // Every step before the exec is joined to it with &&.
    expect(script.slice(write, script.indexOf(exec))).toBe('>> "$1" && shift && ');
  });
});

describe("sweep", () => {
  test("a registry orphan is killed only when its lstart matches", async () => {
    const mod = await import("../../../src/sessions/macos/runner.ts").catch(() => null);
    expect(mod?.createMacosRunner).toBeDefined();
    if (mod === undefined || mod === null) throw new Error("createMacosRunner is missing");
    const lockDir = join(tempDir(), "locks");
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(
      join(lockDir, `members-${ID}`),
      "101 Sat Nov  1 10:00:00 2026\n102 Sat Nov  1 10:00:00 2026\n",
    );
    const clock = new FakeClock(0);
    const killed: number[] = [];
    const runner = mod.createMacosRunner({
      clock,
      logger: new MemoryLogger(clock),
      lockDir,
      model: "claude-opus-5-5",
      env: { HOME: "/Users/u" },
      exec: async (req: RunRequest) => {
        if (req.cmd === "tmux") {
          const gone = reply("", 1);
          return gone.ok ? ok({ ...gone.value, stderr: "no server running on the socket" }) : gone;
        }
        const p = req.args?.at(-1);
        if (p === "101") return reply(" Sat Nov  1 10:00:00 2026\n");
        if (p === "102") return reply("Sun Nov  2 09:00:00 2026\n");
        return reply(""); // the environment scan finds nothing
      },
      kill: (pid: number) => {
        killed.push(pid);
      },
    });
    // tmux says no server runs, so the session is gone and no scan ran before.
    const ended = await runner.sweep?.(REF);
    expect(ended?.ok).toBe(true);
    expect(killed).toEqual([101]);
  });
});
