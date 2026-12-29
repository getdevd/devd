import { describe, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import { createMacosRunner } from "../../../src/sessions/macos/runner.ts";
import type { SessionRef, SessionSpec, SessionTarget } from "../../../src/sessions/runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10";
const REF: SessionRef = {
  sessionId: ID,
  name: "eng:A-1",
  runtime: "claude",
  handle: `devd-${ID}`,
};
const ENGINEER: SessionTarget = { role: "engineer", card: LinearId.parse("A-1") };

const out = (exitCode: number, stderr = ""): Result<RunOutput, RunError> =>
  ok({
    pid: 1,
    exitCode,
    signal: null,
    timedOut: false,
    stdout: "",
    stderr,
    truncated: false,
    durationMs: 1,
  });

/** A runner on a standalone install, with `srt` on the session PATH or not. */
function setup(opts: { srt: boolean; target?: SessionTarget; worktrees?: string[] }) {
  const home = tempDir();
  const bin = tempDir();
  if (opts.srt) {
    writeFileSync(join(bin, "srt"), "#!/bin/sh\n");
    chmodSync(join(bin, "srt"), 0o755);
  }
  const clock = new FakeClock(0);
  const requests: RunRequest[] = [];
  const prepared: string[] = [];
  const lockDir = join(home, "locks");
  const privateDir = join(home, "private");
  const runner = createMacosRunner({
    clock,
    logger: new MemoryLogger(clock),
    lockDir,
    model: "m",
    env: { HOME: home },
    engineerSandbox: { allowedHosts: [] },
    prepareGit: async (_lock, sessionId) => {
      prepared.push(sessionId);
      return ok({ bin: join(lockDir, `codex-git-${sessionId}`), directory: privateDir });
    },
    reconcile: async () => ok("equal"),
    headHoldsSubmodule: async () => ok(false),
    exec: async (req) => {
      requests.push(req);
      if (req.cmd === "ps") return out(0);
      if (req.args?.[2] === "display-message") return out(1, "no server running on /s");
      return out(0);
    },
  });
  const spec: SessionSpec = {
    target: opts.target ?? ENGINEER,
    cwd: "/repo/.devd/worktrees/A-1",
    ...(opts.worktrees === undefined ? {} : { worktrees: opts.worktrees }),
    rolePromptFile: "/home/u/.devd/roles/engineer.md",
    firstMessage: "Start card A-1.",
    sessionId: ID,
    env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` },
    tools: { mcpServers: {}, allowedTools: [] },
  };
  return { runner, requests, prepared, spec, lockDir, privateDir };
}

const tmuxCalls = (requests: readonly RunRequest[]) => requests.filter((r) => r.cmd !== "ps");

describe("without srt", () => {
  test("an Engineer start is refused before any tmux call", async () => {
    const s = setup({ srt: false });
    const res = await s.runner.start(s.spec);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.kind).toBe("sandbox-missing");
    expect(tmuxCalls(s.requests)).toEqual([]);
    expect(s.prepared).toEqual([]);
  });

  test("an Engineer resume is refused before any tmux call", async () => {
    const s = setup({ srt: false });
    const res = await s.runner.resume(REF, s.spec);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.kind).toBe("sandbox-missing");
    expect(tmuxCalls(s.requests)).toEqual([]);
  });

  test("a verifier still starts", async () => {
    const s = setup({ srt: false, target: { ...ENGINEER, verifier: true } });
    expect((await s.runner.start(s.spec)).ok).toBe(true);
    expect(s.prepared).toEqual([]);
  });
});

describe("with srt", () => {
  test("the git wrapper folder is the path prefix of the relay, not on the launch PATH", async () => {
    const s = setup({ srt: true });
    expect((await s.runner.start(s.spec)).ok).toBe(true);
    const launch = s.requests.find((r) => r.args?.includes("new-session"));
    const wrapper = join(s.lockDir, `codex-git-${ID}`);
    expect(launch?.env?.PATH?.split(":")).not.toContain(wrapper);
    expect(launch?.args?.join(" ")).toContain(`devd relay --path-prefix ${wrapper} -- claude`);
    expect(launch?.args?.join(" ")).toContain('"allowUnsandboxedCommands":false');
  });

  test("a resume launches with the same private git folder as the start", async () => {
    const s = setup({ srt: true });
    expect((await s.runner.start(s.spec)).ok).toBe(true);
    expect((await s.runner.resume(REF, s.spec)).ok).toBe(true);
    const launches = s.requests.filter((r) => r.args?.includes("new-session"));
    expect(launches).toHaveLength(2);
    for (const l of launches) expect(l.args?.join(" ")).toContain(s.privateDir);
    expect(s.prepared).toEqual([ID, ID]);
  });

  test("an Engineer with several worktrees is not started", async () => {
    const s = setup({ srt: true, worktrees: ["/a", "/b"] });
    const res = await s.runner.start(s.spec);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.detail).toContain("multiple worktree roots");
    expect(tmuxCalls(s.requests)).toEqual([]);
  });
});
