import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { relayCommand } from "../../../src/cli/relay.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { localRelayCall } from "../../../src/sessions/codex/relay-client.ts";
import { checkEdit } from "../../../src/sessions/guard.ts";
import { createMacosRunner } from "../../../src/sessions/macos/runner.ts";
import type { SessionRef, SessionSpec, SessionTarget } from "../../../src/sessions/runner.ts";
import { sandboxSettings } from "../../../src/sessions/sandbox-policy.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { depsFor, homeWith, SESSION_ENV, SID } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CALL_MS = 60_000;

const output = (stdout: string, exitCode = 0): RunOutput => ({
  pid: 1,
  exitCode,
  signal: null,
  timedOut: false,
  stdout,
  stderr: "",
  truncated: false,
  durationMs: 1,
});

/** A standalone home, a worktree and a running session; the relay serves it. */
function world(clock: FakeClock) {
  const home = homeWith({});
  const locks = join(home, ".devd", "locks");
  const staging = join(home, "staging");
  const worktree = join(home, "work");
  for (const dir of [locks, staging, worktree]) mkdirSync(dir);
  const gitDir = join(home, "gitdir");
  mkdirSync(gitDir);
  writeFileSync(join(worktree, ".git"), `gitdir: ${gitDir}\n`);
  writeFileSync(
    join(locks, `codex-staging-${SID}.json`),
    JSON.stringify({ worktree, directory: staging, branch: "devd/MOX-1", head: "a".repeat(40) }),
  );
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  try {
    opened.value.insertSession({
      session_id: SID,
      name: "eng:MOX-1",
      role: "engineer",
      card_id: "MOX-1",
      project: "devd",
      machine: "hq",
      runtime: "claude",
      handle: SID,
      cwd: worktree,
      status: "running",
      started_at: clock.now(),
      secret_hash: hashSessionSecret(SESSION_ENV.DEVD_SESSION_SECRET),
      launch_runner: "claude",
    });
  } finally {
    opened.value.close();
  }
  return { home, worktree };
}

type Heads = { worktree: string; private: string };

/**
 * Runs the relay around an in-process program. The step and the child are fakes that share
 * one pair of heads, so the order of the calls and their effect are both visible.
 */
async function drive(opts: {
  commands: string[][];
  step?: (heads: Heads, call: number) => Result<string, string>;
  child?: (heads: Heads, args: readonly string[]) => RunOutput;
}) {
  const clock = new FakeClock(0);
  const w = world(clock);
  const log: string[] = [];
  const heads: Heads = { worktree: "w0", private: "p0" };
  let calls = 0;
  const answers: { ok: boolean; stdout: string; stderr: string; exitCode: number | null }[] = [];
  const base = depsFor(
    {
      home: w.home,
      cwd: w.worktree,
      clock,
      env: { ...SESSION_ENV, HOME: w.home, PATH: "/usr/bin:/bin", DEVD_CODEX_ENGINEER: "1" },
    },
    () => {},
    () => {},
  );
  const deps = {
    ...base,
    exec: async (request: RunRequest): Promise<Result<RunOutput, RunError>> => {
      log.push(`run ${request.args?.join(" ")}`);
      return ok(opts.child?.(heads, request.args ?? []) ?? output("ran\n"));
    },
  };
  await relayCommand(["--path-prefix", "/wrapper", "--", "stand-in"], deps, {
    command: ["devd"],
    reconcile: async () => {
      calls += 1;
      log.push("step");
      const reply = opts.step?.(heads, calls) ?? ok("equal");
      if (reply.ok) heads.private = heads.worktree;
      return reply;
    },
    program: async (mailbox) => {
      for (const args of opts.commands) {
        const reply = await localRelayCall(
          mailbox,
          clock,
        )({ args, cwd: w.worktree, timeoutMs: CALL_MS });
        answers.push(
          reply.ok
            ? {
                ok: true,
                stdout: reply.value.stdout,
                stderr: reply.value.stderr,
                exitCode: reply.value.exitCode,
              }
            : { ok: false, stdout: "", stderr: "", exitCode: -1 },
        );
      }
      return 0;
    },
  });
  return { log, heads, answers };
}

describe("the relay publishes around a gate command", () => {
  test.each([
    [["verify", "--card", "C"]],
    [["review", "--card", "C"]],
    [["ship", "C", "--follow"]],
    [["proof", "record"]],
  ])("`%p` starts after a step and ends with one", async (argv) => {
    const r = await drive({ commands: [argv] });
    expect(r.log).toEqual(["step", `run ${argv.join(" ")}`, "step"]);
  });

  test("`tell` publishes nothing", async () => {
    const r = await drive({ commands: [["tell", "em", "hi"]] });
    expect(r.log).toEqual(["run tell em hi"]);
  });

  test("a command that moves the worktree head leaves the private head equal to it", async () => {
    const r = await drive({
      commands: [["review", "--card", "C"]],
      child: (heads) => {
        heads.worktree = "w1";
        return output("rebased\n");
      },
    });
    expect(r.heads).toEqual({ worktree: "w1", private: "w1" });
  });

  test("after a refused step the command does not run, and `tell` still runs", async () => {
    const r = await drive({
      commands: [
        ["verify", "--card", "C"],
        ["tell", "em", "hi"],
      ],
      step: () => err("the heads do not match"),
    });
    expect(r.log).toEqual(["step", "run tell em hi"]);
    const first = r.answers[0];
    expect(first?.exitCode).not.toBe(0);
    expect(first?.stderr).toContain("the heads do not match");
    expect(r.answers[1]?.exitCode).toBe(0);
  });

  test("a step that fails after the command is reported, with the command's own output", async () => {
    const r = await drive({
      commands: [["ship", "C"]],
      step: (_heads, call) => (call === 1 ? ok("equal") : err("cut off")),
    });
    expect(r.log).toEqual(["step", "run ship C", "step"]);
    expect(r.answers[0]?.exitCode).not.toBe(0);
    expect(r.answers[0]?.stdout).toBe("ran\n");
    expect(r.answers[0]?.stderr).toContain("cut off");
  });
});

const ID = "0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10";
const REF: SessionRef = { sessionId: ID, name: "eng:A-1", runtime: "claude", handle: `devd-${ID}` };
const ENGINEER: SessionTarget = { role: "engineer", card: LinearId.parse("A-1") };

const done = (exitCode: number, stderr = ""): Result<RunOutput, RunError> =>
  ok({ ...output("", exitCode), stderr });

/** A runner on a standalone install with `srt` on the session PATH and a fake tmux. */
function runnerWith(over: {
  reconcile: () => Promise<Result<string, string>>;
  submodule?: boolean;
}) {
  const home = tempDir();
  const bin = tempDir();
  writeFileSync(join(bin, "srt"), "#!/bin/sh\n");
  chmodSync(join(bin, "srt"), 0o755);
  const clock = new FakeClock(0);
  const requests: RunRequest[] = [];
  const order: string[] = [];
  const lockDir = join(home, "locks");
  const runner = createMacosRunner({
    clock,
    logger: new MemoryLogger(clock),
    lockDir,
    model: "m",
    env: { HOME: home },
    engineerSandbox: { allowedHosts: [] },
    prepareGit: async (_lock, sessionId) =>
      ok({ bin: join(lockDir, `codex-git-${sessionId}`), directory: join(home, "private") }),
    reconcile: async () => {
      order.push("step");
      return over.reconcile();
    },
    headHoldsSubmodule: async () => ok(over.submodule === true),
    exec: async (req) => {
      requests.push(req);
      if (req.args?.includes("new-session")) order.push("launch");
      if (req.args?.[2] === "display-message") return done(1, "no server running on /s");
      return done(0);
    },
  });
  const spec: SessionSpec = {
    target: ENGINEER,
    cwd: "/repo/.devd/worktrees/A-1",
    rolePromptFile: "/home/u/.devd/roles/engineer.md",
    firstMessage: "Start card A-1.",
    sessionId: ID,
    env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` },
    tools: { mcpServers: {}, allowedTools: [] },
  };
  return { runner, spec, requests, order };
}

const launched = (requests: readonly RunRequest[]) =>
  requests.some((r) => r.args?.includes("new-session"));

describe("a sandboxed start and resume", () => {
  test("a resume publishes before it launches", async () => {
    const s = runnerWith({ reconcile: async () => ok("equal") });
    expect((await s.runner.resume(REF, s.spec)).ok).toBe(true);
    expect(s.order).toEqual(["step", "launch"]);
  });

  test("a start publishes before it launches", async () => {
    const s = runnerWith({ reconcile: async () => ok("equal") });
    expect((await s.runner.start(s.spec)).ok).toBe(true);
    expect(s.order).toEqual(["step", "launch"]);
  });

  test("a failed step refuses the start and the resume", async () => {
    const s = runnerWith({ reconcile: async () => err("the heads do not match") });
    expect((await s.runner.start(s.spec)).ok).toBe(false);
    expect((await s.runner.resume(REF, s.spec)).ok).toBe(false);
    expect(launched(s.requests)).toBe(false);
  });

  test("a HEAD with a submodule refuses the start and the resume", async () => {
    const s = runnerWith({ reconcile: async () => ok("equal"), submodule: true });
    expect((await s.runner.start(s.spec)).ok).toBe(false);
    expect((await s.runner.resume(REF, s.spec)).ok).toBe(false);
    expect(launched(s.requests)).toBe(false);
  });
});

/** Runs `devd hook codex-pre-tool` for one `apply_patch` call; the exit code is the verdict. */
async function patchHook(
  env: Record<string, string>,
  command: string,
  cwd: string,
): Promise<{ code: number }> {
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home, DEVD_SESSION_ID: "session", DEVD_ROLE: "engineer", ...env },
    cwd: "/nonexistent",
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: fakeFactory({}).factory,
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("no session");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("no ship");
    },
    readStdin: async () =>
      JSON.stringify({
        session_id: "native",
        cwd,
        hook_event_name: "PreToolUse",
        tool_name: "apply_patch",
        tool_input: { command },
      }),
  };
  return { code: await main(["hook", "codex-pre-tool"], deps) };
}

describe("the .git file of the worktree", () => {
  const worktree = tempDir();
  writeFileSync(join(worktree, ".git"), "gitdir: /elsewhere\n");
  writeFileSync(join(worktree, "a.ts"), "x\n");

  test("the sandbox settings deny writes to it", () => {
    const settings = sandboxSettings({ worktree, gitFolder: "/locks/private" });
    const Shape = z.object({
      sandbox: z.object({ filesystem: z.object({ denyWrite: z.array(z.string()).default([]) }) }),
    });
    expect(Shape.parse(settings).sandbox.filesystem.denyWrite).toEqual([join(worktree, ".git")]);
  });

  test("the edit guard refuses an edit of it in any letter case, and passes other files", () => {
    const ctx: Parameters<typeof checkEdit>[1] = { role: "engineer", cwd: worktree, worktree };
    expect(checkEdit(join(worktree, ".git"), ctx).allow).toBe(false);
    expect(checkEdit(join(worktree, ".GIT"), ctx).allow).toBe(false);
    expect(checkEdit(join(worktree, "a.ts"), ctx).allow).toBe(true);
  });

  test("an apply_patch of it is refused and a patch of another file passes", async () => {
    const run = (path: string) =>
      patchHook(
        { DEVD_WORKTREE: worktree, DEVD_CODEX_ENGINEER: "1" },
        `*** Begin Patch\n*** Update File: ${path}\n+line\n*** End Patch`,
        worktree,
      );
    expect((await run(join(worktree, ".git"))).code).toBe(2);
    expect((await run(join(worktree, ".Git"))).code).toBe(2);
    expect((await run(join(worktree, "a.ts"))).code).toBe(0);
  });
});
