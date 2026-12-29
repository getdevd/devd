import { describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import type { SessionRef, SessionSpec } from "../../../src/sessions/runner.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { tempDir } from "../../helpers/tmp.ts";

async function loadRunner() {
  const mod = await import("../../../src/sessions/macos/runner.ts").catch(() => null);
  const fn = mod?.createMacosRunner;
  expect(fn).toBeDefined();
  if (fn === undefined) throw new Error("createMacosRunner is missing");
  return fn;
}

const ID = "0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10";
const HANDLE = `devd-${ID}`;
const REF: SessionRef = { sessionId: ID, name: "eng:A-1", runtime: "claude", handle: HANDLE };
const SPEC: SessionSpec = {
  target: { role: "engineer", card: LinearId.parse("A-1") },
  cwd: "/repo/.devd/worktrees/A-1",
  rolePromptFile: "/home/u/.devd/roles/engineer.md",
  firstMessage: "Start card A-1.",
  sessionId: ID,
  secret: "s3cret-value",
  env: { HOME: "/Users/u", PATH: "/usr/bin:/bin" },
  tools: { mcpServers: {}, allowedTools: [] },
};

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

/** A runner whose tmux calls go to `answer`; `has-session` is answered separately. */
async function fakeSetup(answer: (req: RunRequest) => Result<RunOutput, RunError>) {
  const createMacosRunner = await loadRunner();
  const clock = new FakeClock(0);
  const requests: RunRequest[] = [];
  const home = tempDir();
  const lockDir = join(home, "locks");
  const runner = createMacosRunner({
    clock,
    logger: new MemoryLogger(clock),
    lockDir,
    model: "claude-opus-5-5",
    env: { HOME: home },
    exec: async (req) => {
      requests.push(req);
      return answer(req);
    },
  });
  return {
    runner,
    requests,
    lockDir,
    spec: { ...SPEC, env: { HOME: home, PATH: "/usr/bin:/bin" } },
  };
}

/**
 * A tmux stand-in for the unit tier, which may not start a process. The runner and the launch
 * plan are real; this exec reads the plan the way the shell would: the shell script's `$0` is
 * the log path, and what the stand-in prints to stderr goes there. Nothing is written to the
 * log before the start.
 */
type FakeTmux = {
  readonly onNewSession: { readonly stderr: readonly string[]; readonly exitCode: number };
  readonly hasSession: number;
};

async function realSetup(tmux: FakeTmux) {
  const createMacosRunner = await loadRunner();
  const dir = tempDir();
  const lockDir = join(dir, "locks");
  const clock = new FakeClock(0);
  const exec = async (req: RunRequest): Promise<Result<RunOutput, RunError>> => {
    if (req.cmd === "/bin/sh") {
      expect(req.args?.[0]).toBe("-c");
      expect(req.args?.[1]).toBe('exec tmux "$@" 2>>"$0"');
      const logPath = req.args?.[2] ?? "";
      expect(logPath).toBe(join(lockDir, `log-${ID}`));
      expect(req.args?.[3]).toBe("-L");
      appendFileSync(logPath, tmux.onNewSession.stderr.map((l) => `${l}\n`).join(""));
      return out(tmux.onNewSession.exitCode);
    }
    expect(req.cmd).toBe("tmux");
    return tmux.hasSession === 0 ? out(0) : out(tmux.hasSession, "no server running on the socket");
  };
  const runner = createMacosRunner({
    clock,
    logger: new MemoryLogger(clock),
    lockDir,
    model: "claude-opus-5-5",
    env: { HOME: dir },
    exec,
  });
  return { runner, lockDir, spec: { ...SPEC, env: { HOME: dir, PATH: "/usr/bin:/bin" } } };
}

const NEW_SESSION_FAILS: FakeTmux = {
  onNewSession: { stderr: ["line one", "line two"], exitCode: 1 },
  hasSession: 0,
};
const NEW_SESSION_THEN_ENDS: FakeTmux = {
  onNewSession: { stderr: ["server said one", "server said two"], exitCode: 0 },
  hasSession: 1,
};

describe("resume", () => {
  test("each launch binds PID evidence to its existing per-attempt hash", async () => {
    const s = await fakeSetup(() => out(0));
    for (const secret of ["first-fixture-attempt", "second-fixture-attempt"]) {
      expect(await s.runner.resume(REF, { ...s.spec, secret })).toEqual(ok(undefined));
      const start = s.requests.filter((r) => r.cmd === "/bin/sh").at(-1);
      const args = start?.args ?? [];
      const at = args.indexOf("devd-register");
      expect(at).toBeGreaterThan(-1);
      expect(args[at + 1]).toBe(join(s.lockDir, `members-${ID}`));
      expect(args[at + 2]).toBe(join(s.lockDir, `members-${ID}-${hashSessionSecret(secret)}`));
      expect(args[at - 1]).toContain('> "$1") || :; } && shift');
      expect(JSON.stringify(args)).not.toContain(secret);
    }
  });

  test("builds the plan with --resume <id> and is ok when the session stays up", async () => {
    const s = await fakeSetup(() => out(0));
    expect(await s.runner.resume(REF, s.spec)).toEqual(ok(undefined));
    const start = s.requests[0];
    expect(start?.args).toContain("--resume");
    expect(start?.args?.[(start.args?.indexOf("--resume") ?? 0) + 1]).toBe(ID);
    const polls = s.requests.filter((r) => r.args?.includes("has-session"));
    expect(polls.length).toBe(3);
  });

  test("a has-session that turns to exit 1 inside the window is resume-failed", async () => {
    let polls = 0;
    const s = await fakeSetup((req) => {
      if (!req.args?.includes("has-session")) return out(0);
      polls += 1;
      return polls < 2 ? out(0) : out(1, "no server running on the socket");
    });
    const res = await s.runner.resume(REF, s.spec);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.kind).toBe("resume-failed");
    expect(res.error.detail).toContain("the session ended within 3 s of starting");
  });
});

describe("failed start", () => {
  test("a failed new-session adds the last lines the tmux script wrote", async () => {
    const s = await realSetup(NEW_SESSION_FAILS);
    const res = await s.runner.start(s.spec);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.kind).toBe("start-failed");
    expect(res.error.detail).toContain("line one\nline two");
  });

  test("a session that ends during the startup polls adds the log lines", async () => {
    const s = await realSetup(NEW_SESSION_THEN_ENDS);
    const res = await s.runner.resume(REF, s.spec);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.detail).toContain("the session ended within 3 s of starting");
    expect(res.error.detail).toContain("server said one\nserver said two");
  });

  test("a start whose session ends during the startup polls adds the log lines", async () => {
    const s = await realSetup(NEW_SESSION_THEN_ENDS);
    const res = await s.runner.start(s.spec);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.kind).toBe("start-failed");
    expect(res.error.detail).toBe(
      "the session ended within 3 s of starting: server said one\nserver said two",
    );
    expect(existsSync(join(s.lockDir, `secret-${ID}`))).toBe(false);
  });

  test("only the last 20 lines are added", async () => {
    const stderr = Array.from({ length: 30 }, (_, i) => `row ${i + 1}`);
    const s = await realSetup({ onNewSession: { stderr, exitCode: 1 }, hasSession: 0 });
    const res = await s.runner.start(s.spec);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    const last20 = Array.from({ length: 20 }, (_, i) => `row ${i + 11}`).join("\n");
    expect(res.error.detail).toBe(`exit code 1: ${last20}`);
  });

  test("an empty log adds nothing and does not throw", async () => {
    const s = await realSetup({ onNewSession: { stderr: [], exitCode: 1 }, hasSession: 0 });
    const res = await s.runner.start(s.spec);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.detail).toBe("exit code 1");
  });

  test("a log file that is gone adds nothing and does not throw", async () => {
    const s = await fakeSetup((req) => {
      rmSync(join(s.lockDir, `log-${ID}`), { force: true }); // the log is gone before the read
      return out(1, req.cmd === "/bin/sh" ? "boom" : "");
    });
    const res = await s.runner.start(s.spec);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.detail).toBe("exit code 1: boom");
    expect(existsSync(join(s.lockDir, `log-${ID}`))).toBe(false);
  });

  test("the log file has mode 0600 while a session runs", async () => {
    const s = await fakeSetup(() => out(0));
    await s.runner.resume(REF, s.spec);
    const log = join(s.lockDir, `log-${ID}`);
    expect(existsSync(log)).toBe(true);
    expect(existsSync(log) && statSync(log).mode & 0o777).toBe(0o600);
  });
});

describe("secret", () => {
  test("the secret file is removed when new-session fails", async () => {
    const s = await realSetup(NEW_SESSION_FAILS);
    await s.runner.start(s.spec);
    expect(existsSync(join(s.lockDir, `secret-${ID}`))).toBe(false);
  });

  test("the secret file is removed when the session ends during the startup polls", async () => {
    const s = await realSetup(NEW_SESSION_THEN_ENDS);
    const res = await s.runner.resume(REF, s.spec);
    expect(res.ok).toBe(false);
    expect(existsSync(join(s.lockDir, `secret-${ID}`))).toBe(false);
  });
});
