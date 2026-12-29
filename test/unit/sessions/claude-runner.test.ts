import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { type Logger, MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { claudeLaunch } from "../../../src/sessions/claude/launch.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import type { SandboxFinding } from "../../../src/sessions/claude/sandbox.ts";
import { markGone } from "../../../src/sessions/gone-check.ts";
import { currentProbe, probeRefOf } from "../../../src/sessions/ref.ts";
import {
  type SessionRef,
  type SessionRunner,
  type SessionSpec,
  type SessionStatus,
  type SessionTarget,
  segmentReaderOf,
  transcriptReaderOf,
} from "../../../src/sessions/runner.ts";
import { commandTree, FakeProc } from "../../helpers/fake-proc.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { COUNTED, writeFixture } from "../../helpers/transcript-fixture.ts";

const ID = "5d0e8f3a-1b2c-4d5e-8f90-a1b2c3d4e5f6";

describe("Linux liveness probe", () => {
  const ref = { sessionId: ID, name: "test", runtime: "claude", handle: `devd-session-${ID}` };
  function fixture(replies: Reply[] = [ok(output({ stdout: "active\n" })), ok(output())]) {
    const clock = new FakeClock(100_000);
    const requests: RunRequest[] = [];
    const deps = {
      clock,
      logger: new MemoryLogger(clock),
      env: {},
      exec: async (req: RunRequest) => {
        requests.push(req);
        return replies.shift() ?? ok(output());
      },
    };
    return { clock, requests, deps };
  }
  test.each([
    ["LoadState=not-found\nActiveState=inactive\nJob=\n", true],
    ["LoadState=not-found\nActiveState=inactive\nJob=42\n", false],
    ["LoadState=loaded\nActiveState=activating\nJob=42\n", false],
    ["LoadState=not-found\nActiveState=inactive\n", false],
  ])(
    "proves attempt absence only from a missing service with no job (%j)",
    async (stdout, absent) => {
      const f = fixture([ok(output({ stdout }))]);
      const runner = createClaudeRunner({ ...f.deps, model: "unused", lockDir: tempDir() });
      expect(await runner.attemptUnitAbsent?.(ID)).toBe(absent);
      expect(f.requests[0]?.args).toEqual([
        "--user",
        "show",
        "--all",
        ref.handle,
        "-p",
        "LoadState",
        "-p",
        "ActiveState",
        "-p",
        "Job",
      ]);
    },
  );

  test.each(["claude", "codex"])(
    "local %s strict probe rejects an old row before or during the observations",
    async (runtime) => {
      const f = fixture();
      const opened = Store.open(join(tempDir(), "probe.db"), f.clock);
      if (!opened.ok) throw new Error(opened.error.kind);
      const store = opened.value;
      try {
        store.insertSession({
          session_id: ID,
          name: "tl:p",
          role: "tl",
          card_id: null,
          project: "p",
          machine: "hq",
          runtime,
          ...(runtime === "codex" ? { native_session_id: crypto.randomUUID() } : {}),
          handle: ref.handle,
          cwd: "/unused",
          status: "running",
          started_at: f.clock.now(),
          secret_hash: "a".repeat(64),
        });
        const row = store.getSession(ID);
        if (!row) throw new Error("missing fixture");
        const requested = probeRefOf(row, store);
        let replaced = false;
        const runner = createClaudeRunner({
          ...f.deps,
          model: "unused",
          lockDir: tempDir(),
          probeCurrent: (r) => currentProbe(store, r),
          exec: async (req) => {
            f.requests.push(req);
            if (replaced) {
              store.recordSessionExit(ID, "stop");
              f.clock.advance(1);
              store.markSessionResumed(ID);
            }
            return ok(output({ stdout: req.cmd === "systemctl" ? "active\n" : "" }));
          },
        });
        expect(await runner.probeLive?.(requested, { timeoutMs: 100 })).toEqual(ok(true));
        const before = f.requests.length;
        expect(
          (
            await runner.probeLive?.(
              { ...requested, attemptHash: "b".repeat(64) },
              { timeoutMs: 100 },
            )
          )?.ok,
        ).toBe(false);
        expect(f.requests).toHaveLength(before);
        replaced = true;
        expect((await runner.probeLive?.(requested, { timeoutMs: 100 }))?.ok).toBe(false);
      } finally {
        store.close();
      }
    },
  );

  test("checks both names regardless of start grace", async () => {
    const { probeLinuxSession } = await import("../../../src/sessions/claude/runner.ts");
    expect(probeLinuxSession).toBeDefined();
    if (!probeLinuxSession) return;
    for (const age of [59_999, 60_000, 60_001]) {
      const f = fixture();
      expect(await probeLinuxSession({ ...ref, startedAtMs: f.clock.now() - age }, f.deps)).toEqual(
        ok(true),
      );
      expect(f.requests.map(({ cmd, args, timeoutMs }) => ({ cmd, args, timeoutMs }))).toEqual([
        // hygiene-allow real-deadline: this asserts the fake-clock request.
        { cmd: "systemctl", args: ["--user", "is-active", ref.handle], timeoutMs: 5_000 },
        {
          cmd: "tmux",
          args: ["-L", `devd-${ID}`, "has-session", "-t", `=devd-${ID}`],
          // hygiene-allow real-deadline: this asserts the fake-clock request.
          timeoutMs: 5_000,
        },
      ]);
    }
  });
  test("does not count a longer tmux session name as live", async () => {
    const { probeLinuxSession } = await import("../../../src/sessions/claude/runner.ts");
    expect(probeLinuxSession).toBeDefined();
    if (!probeLinuxSession) return;
    const clock = new FakeClock(100_000);
    const requests: RunRequest[] = [];
    const deps = {
      clock,
      logger: new MemoryLogger(clock),
      env: {},
      exec: async (req: RunRequest) => {
        requests.push(req);
        if (req.cmd === "systemctl") return ok(output({ stdout: "active\n" }));
        const args = req.args ?? [];
        const target = args[args.indexOf("-t") + 1] ?? "";
        const longer = `devd-${ID}-extra`;
        const hit = target.startsWith("=") ? target.slice(1) === longer : longer.startsWith(target);
        return ok(output({ exitCode: hit ? 0 : 1 }));
      },
    };
    expect(await probeLinuxSession(ref, deps)).toEqual(ok(false));
    expect(requests.at(-1)?.args ?? []).toContain(`=devd-${ID}`);
  });
  test("returns status-failed before any command for a non-positive timeout", async () => {
    const { probeLinuxSession } = await import("../../../src/sessions/claude/runner.ts");
    expect(probeLinuxSession).toBeDefined();
    if (!probeLinuxSession) return;
    for (const timeoutMs of [0, -1, Number.NaN]) {
      const f = fixture();
      const result = await probeLinuxSession(ref, f.deps, { timeoutMs });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.kind).toBe("status-failed");
      expect(f.requests).toHaveLength(0);
      const other = await probeLinuxSession({ ...ref, runtime: "other" }, f.deps, { timeoutMs });
      expect(other.ok).toBe(false);
    }
  });
  test("rejects mismatches, non-positive and unreadable results", async () => {
    const { probeLinuxSession } = await import("../../../src/sessions/claude/runner.ts");
    expect(probeLinuxSession).toBeDefined();
    if (!probeLinuxSession) return;
    const f = fixture();
    expect(await probeLinuxSession({ ...ref, runtime: "other" }, f.deps)).toEqual(ok(false));
    expect(f.requests).toHaveLength(0);
    for (const state of ["activating", "active extra", "active\nactive"]) {
      expect(await probeLinuxSession(ref, fixture([ok(output({ stdout: state }))]).deps)).toEqual(
        ok(false),
      );
    }
    expect(
      await probeLinuxSession(
        ref,
        fixture([ok(output({ stdout: "active  \n" })), ok(output())]).deps,
      ),
    ).toEqual(ok(true));
    expect(
      await probeLinuxSession(ref, fixture([ok(output({ stdout: "inactive", exitCode: 3 }))]).deps),
    ).toEqual(ok(false));
    expect(
      await probeLinuxSession(
        ref,
        fixture([ok(output({ stdout: "active" })), ok(output({ exitCode: 1 }))]).deps,
      ),
    ).toEqual(ok(false));
    for (const reply of [
      err<RunError>({ kind: "no-timeout" }),
      ok(output()),
      ok(output({ stdout: "active", truncated: true })),
      ok(output({ stdout: "active", timedOut: true })),
      ok(output({ stdout: "active", signal: "SIGKILL" })),
    ]) {
      expect((await probeLinuxSession(ref, fixture([reply]).deps)).ok).toBe(false);
    }
  });
  test("cancels either command and waits for settlement before rejecting late success", async () => {
    const { probeLinuxSession } = await import("../../../src/sessions/claude/runner.ts");
    expect(probeLinuxSession).toBeDefined();
    if (!probeLinuxSession) return;
    for (const stage of [0, 1]) {
      const f = fixture();
      const abort = new AbortController();
      let finish: ((value: Reply) => void) | undefined;
      let signal: AbortSignal | undefined;
      let calls = 0;
      const deps = {
        ...f.deps,
        exec: async (req: RunRequest, runDeps: { signal?: AbortSignal }) => {
          f.requests.push(req);
          if (calls++ === 0 && stage === 1) {
            f.clock.advance(1_000);
            return ok(output({ stdout: "active" }));
          }
          signal = runDeps.signal;
          return new Promise<Reply>((resolve) => {
            finish = resolve;
          });
        },
      };
      let settled = false;
      const pending = probeLinuxSession(ref, deps, {
        // hygiene-allow real-deadline: the fake clock controls this deadline.
        timeoutMs: 3_000,
        signal: abort.signal,
      }).finally(() => {
        settled = true;
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(f.requests.at(-1)?.timeoutMs).toBe(stage === 1 ? 2_000 : 3_000);
      if (stage === 0) abort.abort();
      else f.clock.advance(2_000);
      expect(signal?.aborted).toBe(true);
      await Promise.resolve();
      expect(settled).toBe(false);
      finish?.(ok(output({ stdout: "active" })));
      expect((await pending).ok).toBe(false);
      expect(f.requests).toHaveLength(stage + 1);
    }
    const f = fixture();
    const abort = new AbortController();
    abort.abort();
    expect((await probeLinuxSession(ref, f.deps, { signal: abort.signal })).ok).toBe(false);
    expect(f.requests).toHaveLength(0);
  });
  test.each(["expiry", "cancellation"])(
    "%s after systemctl settles prevents tmux from starting",
    async (cause) => {
      const { probeLinuxSession } = await import("../../../src/sessions/claude/runner.ts");
      const f = fixture();
      const abort = new AbortController();
      let runSignal: AbortSignal | undefined;
      let reads = 0;
      const deps = {
        ...f.deps,
        exec: (req: RunRequest, runDeps: { signal?: AbortSignal }) => {
          f.requests.push(req);
          if (req.cmd !== "systemctl") return Promise.resolve(ok(output()));
          runSignal = runDeps.signal;
          return Promise.resolve(
            ok({
              ...output(),
              get stdout() {
                reads++;
                if (cause === "expiry") f.clock.advance(3_000);
                else abort.abort();
                return "active\n";
              },
            }),
          );
        },
      };
      // hygiene-allow real-deadline: the fake clock controls this deadline.
      const pending = probeLinuxSession(ref, deps, { timeoutMs: 3_000, signal: abort.signal });
      expect(f.requests.map(({ cmd, args, timeoutMs }) => ({ cmd, args, timeoutMs }))).toEqual([
        // hygiene-allow real-deadline: this asserts the fake-clock request.
        { cmd: "systemctl", args: ["--user", "is-active", ref.handle], timeoutMs: 3_000 },
      ]);
      expect(runSignal?.aborted).toBe(false);
      expect(await pending).toEqual(
        err({ kind: "status-failed", detail: "observation cancelled or timed out" }),
      );
      expect(reads).toBe(1);
      expect(runSignal?.aborted).toBe(true);
      expect(f.requests.map((request) => request.cmd)).toEqual(["systemctl"]);
      expect(f.clock.pendingTimers()).toBe(0);
    },
  );
});

const RECORDED: SandboxFinding = {
  passed: true,
  settings: { sandbox: { enabled: true, allowUnsandboxedCommands: false } },
};

function output(over: Partial<RunOutput> = {}): RunOutput {
  return {
    pid: 1,
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: "",
    stderr: "",
    truncated: false,
    durationMs: 1,
    ...over,
  };
}

type Reply = Result<RunOutput, RunError>;

/**
 * Waits for `work` while moving the fake clock `stepMs` whenever a timer is armed. It
 * yields to the event loop between steps, passes on a rejection, and fails the test
 * when `work` has not settled after `maxSteps` steps.
 */
async function driveClock<T>(
  clock: FakeClock,
  work: Promise<T>,
  stepMs: number,
  maxSteps = 100,
): Promise<T> {
  let settled = false;
  const guarded = work.finally(() => {
    settled = true;
  });
  for (let i = 0; i < maxSteps && !settled; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (!settled && clock.pendingTimers() > 0) clock.advance(stepMs);
  }
  if (!settled) throw new Error(`the work did not settle in ${maxSteps} clock steps`);
  return guarded;
}

function setup(
  opts: {
    sandbox?: SandboxFinding;
    codex?: Reply;
    codexSandbox?: Reply;
    codexNetworkAccess?: boolean;
    pendingHook?: string;
    extraHook?: boolean;
    reply?: (req: RunRequest) => Reply;
    /** The answer to `claude --version`. */
    version?: (req: RunRequest) => Reply;
    /** The answers to the status polls after a launch, in order; then "active". */
    polls?: (Reply | "hang" | ((req: RunRequest) => Promise<Reply>))[];
    env?: Record<string, string>;
    limits?: Parameters<typeof createClaudeRunner>[0]["limits"];
    effort?: Parameters<typeof createClaudeRunner>[0]["effort"];
    clock?: FakeClock;
    logger?: Logger;
  } = {},
) {
  const home = tempDir();
  mkdirSync(join(home, ".claude"));
  if (opts.codex !== undefined) mkdirSync(join(home, "codex-login"), { mode: 0o700 });
  const procDir = join(home, "proc");
  mkdirSync(procDir);
  const requests: RunRequest[] = [];
  const clock = opts.clock ?? new FakeClock(1_000);
  const memory = new MemoryLogger(clock);
  const logger = opts.logger ?? memory;
  const answer = (req: RunRequest): Reply | Promise<Reply> => {
    if (req.cmd === "claude") return opts.version?.(req) ?? ok(output({ stdout: "1.0.0\n" }));
    if (opts.reply !== undefined) return opts.reply(req);
    if (req.cmd !== "systemctl" || (req.args ?? []).includes("set-property")) return ok(output());
    const next = opts.polls?.shift();
    // A check that does not answer is killed at its timeout, as run() does.
    if (next === "hang")
      return new Promise((resolve) => {
        clock.timer(req.timeoutMs ?? 0, () =>
          resolve(ok(output({ exitCode: null, timedOut: true }))),
        );
      });
    if (typeof next === "function") return next(req);
    return next ?? ok(output({ stdout: "active\n" }));
  };
  const runner = createClaudeRunner({
    clock,
    logger,
    lockDir: join(home, "locks"),
    // An empty process table, so a stop does not read the host's /proc (absent on macOS).
    procDir,
    model: "claude-opus-5-5",
    platform: "linux",
    ...(opts.codex === undefined
      ? {}
      : {
          codexHome: join(home, "codex-login"),
          prepareCodexGit: async () =>
            ok({ bin: join(home, "codex-git-bin"), directory: join(home, "private-git") }),
          codexNetworkAccess: opts.codexNetworkAccess === true,
        }),
    env: { HOME: home, XDG_RUNTIME_DIR: "/run/user/1000", ...opts.env },
    newId: () => ID,
    ...(opts.limits === undefined ? {} : { limits: opts.limits }),
    ...(opts.effort === undefined ? {} : { effort: opts.effort }),
    sandbox: opts.sandbox ?? { passed: false },
    exec: async (req) => {
      requests.push(req);
      if (req.purpose === "session: check trusted Codex worker hooks") {
        const hooks = [
          ["preToolUse", "codex-pre-tool"],
          ["sessionStart", "codex-session-start"],
          ["userPromptSubmit", "codex-prompt-submit"],
          ["stop", "codex-stop"],
        ].map(([eventName, verb]) => ({
          eventName,
          command: `devd hook ${verb}`,
          enabled: true,
          trustStatus: opts.pendingHook === eventName ? "untrusted" : "trusted",
          sourcePath: join(home, "codex-login", "hooks.json"),
          matcher: null,
        }));
        if (opts.extraHook && hooks[0])
          hooks.push({ ...hooks[0], sourcePath: join(home, "wt", ".codex", "hooks.json") });
        return ok(
          output({ stdout: JSON.stringify({ id: 2, result: { data: [{ errors: [], hooks }] } }) }),
        );
      }
      if (req.cmd === "codex" && opts.codex !== undefined)
        return req.args?.[0] === "sandbox" ? (opts.codexSandbox ?? opts.codex) : opts.codex;
      return answer(req);
    },
  });
  function spec(target: SessionTarget): SessionSpec {
    return {
      target,
      cwd: join(home, "wt"),
      rolePromptFile: join(home, "role.md"),
      firstMessage: "go",
      env: {
        HOME: home,
        PATH: "/usr/bin",
        XDG_RUNTIME_DIR: "/run/user/1000",
        CLAUDE_CODE_OAUTH_TOKEN: "oauth-token-value",
      },
      tools: { mcpServers: {}, allowedTools: [] },
    };
  }
  return { home, requests, runner, spec, clock, logger: memory };
}

const ENGINEER: SessionTarget = { role: "engineer", card: LinearId.parse("A-1") };

describe("Codex in the shared Linux session supervisor", () => {
  const target: SessionTarget = {
    role: "engineer",
    card: LinearId.parse("A-1"),
    model: "codex-model",
    launch: { runner: "codex", provider: "openai" },
  };

  test("a long role goes by a private file and stop removes what the unit left", async () => {
    const s = setup({ codex: ok(output()) });
    const spec = s.spec(target);
    const role = `# Role: Engineer\n${'rule $x "q"\n'.repeat(3000)}`;
    writeFileSync(spec.rolePromptFile, role);
    const start = await s.runner.start(spec);
    if (!start.ok) throw new Error("start failed");
    const launch = s.requests.find((req) => req.cmd === "systemd-run");
    for (const word of launch?.args ?? []) expect(Buffer.byteLength(word)).toBeLessThan(4000);
    const path = join(s.home, "locks", `instructions-${ID}`);
    expect(launch?.args).toContain(path);
    // The unit has not read the file: a stop removes it, with the first message.
    writeFileSync(path, role, { mode: 0o600 });
    writeFileSync(join(s.home, "locks", `message-${ID}`), "go");
    expect((await s.runner.stop(start.value)).ok).toBe(true);
    expect(existsSync(path)).toBe(false);
    expect(existsSync(join(s.home, "locks", `message-${ID}`))).toBe(false);
  });

  test.each([
    ["not-found", "inactive", true],
    ["loaded", "active", false],
  ])("Codex resume after a unit name collision with %s and %s", async (load, active, retry) => {
    const unit = `devd-session-${ID}`;
    let launches = 0;
    let statusReads = 0;
    const s = setup({
      codex: ok(output()),
      reply(req) {
        if (req.cmd === "systemd-run" && ++launches === 1)
          return ok(
            output({
              exitCode: 1,
              stderr: `Unit ${unit}.service was already loaded or has a fragment file.`,
            }),
          );
        switch (req.args?.[1]) {
          case "show":
            expect(req.args).toEqual([
              "--user",
              "show",
              unit,
              "-p",
              "LoadState",
              "-p",
              "ActiveState",
            ]);
            return ok(output({ stdout: `LoadState=${load}\nActiveState=${active}\n` }));
          case "is-active":
            return ok(output({ stdout: ++statusReads === 1 ? "inactive\n" : "active\n" }));
        }
        return ok(output());
      },
    });
    const spec = { ...s.spec(target), secret: "a".repeat(64) };
    writeFileSync(spec.rolePromptFile, "Engineer role instructions");
    const nativeSessionId = crypto.randomUUID();
    const result = await s.runner.resume(
      { sessionId: ID, name: "eng:A-1", runtime: "codex", handle: unit, nativeSessionId },
      spec,
    );
    expect(result.ok).toBe(retry);
    expect(launches).toBe(retry ? 2 : 1);
    for (const req of s.requests.filter((request) => request.cmd === "systemd-run"))
      expect(req.args).toContain(nativeSessionId);
  });

  test("start and resume use the supervised unit and preserve the native conversation", async () => {
    const s = setup({ codex: ok(output()) });
    const spec = s.spec(target);
    writeFileSync(spec.rolePromptFile, "Engineer role instructions");
    const start = await s.runner.start(spec);
    expect(start).toMatchObject({ ok: true, value: { runtime: "codex", sessionId: ID } });
    if (!start.ok) throw new Error("start failed");
    expect(await s.runner.resume(start.value, spec)).toMatchObject({
      ok: false,
      error: { detail: expect.stringContaining("native session ID") },
    });
    const nativeSessionId = crypto.randomUUID();
    expect((await s.runner.resume({ ...start.value, nativeSessionId }, spec)).ok).toBe(true);
    const launches = s.requests.filter((req) => req.cmd === "systemd-run");
    expect(launches).toHaveLength(2);
    expect(launches[0]?.args).toContain("codex-model");
    expect(launches[0]?.env?.PATH).toStartWith(join(s.home, "codex-git-bin"));
    expect(launches[1]?.env?.PATH).toBe(launches[0]?.env?.PATH);
    const temp = launches[0]?.env?.TMPDIR ?? "";
    expect(temp).toStartWith(join(s.home, ".devd", "tmp", "session"));
    expect(launches[0]?.args).toContain('default_permissions="devd_engineer"');
    expect(launches[0]?.args).toContain(
      `permissions.devd_engineer.filesystem={"/"="read",":workspace_roots"="write","${join(s.home, "private-git")}"="write","${temp}"="write"}`,
    );
    expect(launches[0]?.args).not.toContain(nativeSessionId);
    expect(launches[1]?.args).toContain(nativeSessionId);
    const hooks = join(s.home, "codex-login", "hooks.json");
    expect(statSync(hooks).mode & 0o777).toBe(0o600);
    expect(readFileSync(hooks, "utf8")).toContain("devd hook codex-session-start");
    expect(s.requests.filter((req) => req.cmd === "claude")).toHaveLength(0);
  });

  test.each([false, true])(
    "pins Codex shell networking to %s in readiness and launch",
    async (enabled) => {
      const s = setup({ codex: ok(output()), codexNetworkAccess: enabled });
      const spec = s.spec(target);
      writeFileSync(spec.rolePromptFile, "Engineer role instructions");
      expect((await s.runner.start(spec)).ok).toBe(true);
      const probe = s.requests.find((req) => req.args?.[0] === "sandbox");
      const launch = s.requests.find((req) => req.cmd === "systemd-run");
      const setting = `permissions.devd_engineer.network.enabled=${enabled}`;
      expect(probe?.args).toContain(setting);
      expect(launch?.args).toContain(setting);
    },
  );

  test("leaves a conflicting hook manifest intact and refuses to start a unit", async () => {
    const s = setup({ codex: ok(output()) });
    const hooks = join(s.home, "codex-login", "hooks.json");
    const existing = '{"hooks":{}}';
    writeFileSync(hooks, existing, { mode: 0o600 });
    expect(await s.runner.start(s.spec(target))).toMatchObject({
      ok: false,
      error: { detail: expect.stringContaining("hooks.json differs from the devd manifest") },
    });
    expect(readFileSync(hooks, "utf8")).toBe(existing);
    expect(s.requests.map((req) => req.args?.[0])).toEqual(["login", "sandbox"]);
  });

  test("refuses to launch when even one required Codex hook lacks trust", async () => {
    const s = setup({ codex: ok(output()), pendingHook: "preToolUse" });
    expect(await s.runner.start(s.spec(target))).toMatchObject({
      ok: false,
      error: { detail: expect.stringContaining("trust for all devd worker hooks") },
    });
    expect(s.requests.some((req) => req.cmd === "systemd-run")).toBe(false);
  });

  test("refuses an extra trusted hook from the worktree", async () => {
    const s = setup({ codex: ok(output()), extraHook: true });
    expect(await s.runner.start(s.spec(target))).toMatchObject({
      ok: false,
      error: { detail: expect.stringContaining("devd worker hooks") },
    });
    expect(s.requests.some((req) => req.cmd === "systemd-run")).toBe(false);
  });

  test("refuses configured Engineer settings Codex cannot enforce before preparing a unit", async () => {
    const s = setup({
      codex: ok(output()),
      limits: () => ({ contextTokens: 150_000, autocompactPercent: 80, deniedTools: ["Write"] }),
      effort: () => "max",
    });
    const spec = s.spec({ ...target, extraTools: ["Artifact"] });
    const result = await s.runner.start({ ...spec, worktrees: [spec.cwd, "/sibling"] });
    expect(result).toEqual({
      ok: false,
      error: {
        kind: "start-failed",
        detail:
          "Codex Engineer cannot enforce these configured settings: sessions.engineer.denied_tools, effort.engineer, extra tools, multiple worktree roots",
      },
    });
    expect(s.requests).toEqual([]);
  });

  test("a signed-in worker with an unavailable Codex sandbox starts no unit", async () => {
    const s = setup({ codex: ok(output()), codexSandbox: ok(output({ exitCode: 1 })) });
    const spec = s.spec(target);
    expect(await s.runner.start(spec)).toMatchObject({
      ok: false,
      error: { detail: expect.stringContaining("Codex workspace sandbox is unavailable") },
    });
    expect(s.requests.map((req) => req.args?.[0])).toEqual(["login", "sandbox"]);
    expect(s.requests[1]?.cwd).toBe(spec.cwd);
  });

  test("a signed-out worker starts no unit and does not fall back to Claude", async () => {
    const s = setup({
      codex: ok(output({ exitCode: 1, stderr: "Not logged in" })),
      env: { CODEX_HOME: "/inherited", OPENAI_API_KEY: "caller-key" },
    });
    expect(await s.runner.start(s.spec(target))).toMatchObject({
      ok: false,
      error: { detail: "Codex worker login is unavailable" },
    });
    expect(s.requests.map((req) => req.cmd)).toEqual(["codex"]);
    const probe = s.requests[0];
    expect(probe?.args).toEqual(["login", "status"]);
    expect(probe?.env?.CODEX_HOME).toBe(join(s.home, "codex-login"));
    expect(probe?.env?.OPENAI_API_KEY).toBeUndefined();
  });
});

describe("claude session runner limits", () => {
  const TL: SessionTarget = { role: "tl", project: "p1" };
  const launched = (s: ReturnType<typeof setup>) => {
    const req = s.requests.filter((r) => r.cmd === "systemd-run").at(-1);
    return { args: req?.args ?? [], env: req?.env ?? {} };
  };

  test("a start and a resume pass the role's limits to the launch", async () => {
    let limits = { contextTokens: 300000, autocompactPercent: 70 };
    const s = setup({ limits: (role) => (role === "tl" ? limits : {}) });
    const started = await s.runner.start(s.spec(TL));
    expect(started.ok).toBe(true);
    expect(launched(s).args).toContain("--autocompact");
    expect(launched(s).args[launched(s).args.indexOf("--autocompact") + 1]).toBe("300000");
    expect(launched(s).env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBe("70");
    limits = { contextTokens: 100000, autocompactPercent: 50 };
    const ref = { sessionId: ID, name: "tl:p1", runtime: "claude", handle: `devd-session-${ID}` };
    expect((await s.runner.resume(ref, s.spec(TL))).ok).toBe(true);
    expect(launched(s).args[launched(s).args.indexOf("--autocompact") + 1]).toBe("100000");
    expect(launched(s).env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBe("50");
  });

  test("a start and a resume pass the role's effort to the launch", async () => {
    let level: "low" | "max" | undefined = "low";
    const s = setup({ effort: (role) => (role === "tl" ? level : undefined) });
    const flagAt = () => launched(s).args.indexOf("--effort");
    expect((await s.runner.start(s.spec(TL))).ok).toBe(true);
    expect(launched(s).args[flagAt() + 1]).toBe("low");
    expect(launched(s).env.CLAUDE_CODE_EFFORT_LEVEL).toBe("low");
    level = "max";
    const ref = { sessionId: ID, name: "tl:p1", runtime: "claude", handle: `devd-session-${ID}` };
    expect((await s.runner.resume(ref, s.spec(TL))).ok).toBe(true);
    expect(launched(s).args[flagAt() + 1]).toBe("max");
    expect(launched(s).env.CLAUDE_CODE_EFFORT_LEVEL).toBe("max");
    await s.runner.start(s.spec(ENGINEER));
    expect(launched(s).args).not.toContain("--effort");
    expect(launched(s).args).not.toContain("--settings");
  });

  test("an Engineer with no limits gets neither", async () => {
    const s = setup({ limits: () => ({}) });
    await s.runner.start(s.spec(ENGINEER));
    expect(launched(s).args).not.toContain("--autocompact");
    expect(launched(s).env).not.toHaveProperty("CLAUDE_AUTOCOMPACT_PCT_OVERRIDE");
  });
});

describe("claude session runner", () => {
  test("start runs exactly the launch request, with the fixed id, and returns the session", async () => {
    const s = setup();
    const spec = s.spec(ENGINEER);
    const res = await s.runner.start(spec);
    const plan = claudeLaunch(spec, {
      sessionId: ID,
      model: "claude-opus-5-5",
      platform: "linux",
      messagePath: join(s.home, "locks", `message-${ID}`),
    });
    expect(res).toEqual(
      ok({ sessionId: ID, name: "eng:A-1", runtime: "claude", handle: plan.unit }),
    );
    expect(s.requests.filter((r) => r.cmd === "systemd-run")).toHaveLength(1);
    // Delegation: the runner runs claudeLaunch's plan as it is.
    expect(s.requests.find((r) => r.cmd === "systemd-run")).toMatchObject({
      cmd: "systemd-run",
      args: plan.args,
      env: { ...plan.env, TMPDIR: expect.stringContaining(join(s.home, ".devd", "tmp")) },
    });
    expect(
      s.requests.find((r) => r.cmd === "systemd-run")?.env?.CLAUDE_CODE_OAUTH_TOKEN,
    ).toBeUndefined();
    // The plan itself, written out: what a real session gets, independent of claudeLaunch.
    const wt = join(s.home, "wt");
    expect(s.requests.find((r) => r.cmd === "systemd-run")).toMatchObject({
      cmd: "systemd-run",
      // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
      timeoutMs: 60_000,
      args: [
        ...["--user", "--unit", `devd-session-${ID}`, "--description", "devd session eng:A-1"],
        ...["--collect", "--quiet", "--property=Type=forking"],
        // An Engineer runs in the capped work slice; its memory limits have their own tests.
        ...["--slice=devd-work.slice", "--property=MemoryHigh=40%", "--property=MemoryMax=50%"],
        ...[
          "--property=MemorySwapMax=0",
          "--property=OOMPolicy=stop",
          "--property=OOMScoreAdjust=500",
        ],
        ...["--working-directory", wt],
        ...["--setenv", "HOME", "--setenv", "PATH", "--setenv", "XDG_RUNTIME_DIR"],
        ...["--setenv", "DISABLE_AUTOUPDATER"],
        ...["--setenv", "GIT_CONFIG_KEY_0", "--setenv", "GIT_CONFIG_VALUE_0"],
        ...["--setenv", "GIT_CONFIG_COUNT", "--setenv", "DEVD_SESSION_ID"],
        ...["--setenv", "DEVD_ROLE", "--setenv", "DEVD_CARD", "--setenv", "DEVD_WORKTREE"],
        ...["--setenv", "COMPOSE_PROJECT_NAME", "--setenv", "TMPDIR"],
        ...["--", "tmux", "-L", `devd-${ID}`, "new-session", "-d", "-s", `devd-${ID}`, "-c", wt],
        // An Engineer's launch reads the engineer file first; its script has its own tests.
        ...["--", "sh", "-c", expect.any(String), "devd-engineer-env"],
        ...["env", "-u", "ANTHROPIC_BASE_URL", "-u", "ANTHROPIC_AUTH_TOKEN"],
        ...["-u", "ANTHROPIC_API_KEY", "-u", "CLAUDE_CODE_OAUTH_TOKEN"],
        ...["-u", "TMUX", "-u", "TMUX_PANE"],
        ...["-u", "DEVD_VERIFIER_STAGING_SECRET_FILE", "-u", "DEVD_VERIFIER_STAGING_PROOF_TOOLS"],
        ...["-u", "DEVD_CODEX_ENGINEER", "-u", "DEVD_CODEX_VERIFIER"],
        // The first message is read from a file, so the command line holds only its path.
        ...["sh", "-c", expect.any(String), "devd-message", join(s.home, "locks", `message-${ID}`)],
        ...[
          "claude",
          "--session-id",
          ID,
          "--remote-control",
          "eng:A-1",
          "--model",
          "claude-opus-5-5",
        ],
        ...["--permission-mode", "bypassPermissions", "--allow-dangerously-skip-permissions"],
        ...["--append-system-prompt-file", join(s.home, "role.md"), "--disallowedTools"],
        ...["Bash(git push:*)", "Bash(gh pr create:*)", "Bash(gh pr merge:*)"],
        ...["Bash(git config core.hooksPath:*)", "Artifact", "SendFeedback", "Workflow"],
        ...["AskUserQuestion", "ScheduleWakeup", "ReportFindings", "ReadNotifications"],
        ...["ListAgents", "Skill", "Agent", "--tools", "Bash", "Read", "Edit", "Write"],
        ...["--disable-slash-commands", "--strict-mcp-config", "--"],
      ],
    });
    expect(s.requests[0]?.env).toEqual({
      HOME: s.home,
      PATH: `${s.home}/.local/bin:/usr/bin`,
      XDG_RUNTIME_DIR: "/run/user/1000",
      DISABLE_AUTOUPDATER: "1",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "init.templateDir",
      GIT_CONFIG_VALUE_0: `${s.home}/.devd/git-template/A-1`,
      DEVD_SESSION_ID: ID,
      DEVD_ROLE: "engineer",
      DEVD_CARD: "A-1",
      DEVD_WORKTREE: wt,
      COMPOSE_PROJECT_NAME: "a-1",
    });
  });

  test("start with a session id whose unit is running launches nothing", async () => {
    const S = "7a1b2c3d-0000-4000-8000-00000000000a";
    const s = setup();
    const res = await s.runner.start({ ...s.spec(ENGINEER), sessionId: S });
    expect(res).toEqual(
      ok({
        sessionId: S,
        name: "eng:A-1",
        runtime: "claude",
        handle: `devd-session-${S}`,
        alreadyRunning: true,
      }),
    );
    expect(s.requests.map((r) => r.cmd)).toEqual(["systemctl"]);
    expect(s.requests[0]?.args).toEqual(["--user", "is-active", `devd-session-${S}`]);
  });

  test("start with a session id whose unit is not running launches it once under that id", async () => {
    const S = "7a1b2c3d-0000-4000-8000-00000000000b";
    const s = setup({ polls: [ok(output({ exitCode: 3, stdout: "inactive\n" }))] });
    const res = await s.runner.start({ ...s.spec(ENGINEER), sessionId: S });
    expect(res).toEqual(
      ok({ sessionId: S, name: "eng:A-1", runtime: "claude", handle: `devd-session-${S}` }),
    );
    const launches = s.requests.filter((r) => r.cmd === "systemd-run");
    expect(launches).toHaveLength(1);
    const args = launches[0]?.args ?? [];
    expect(args[args.indexOf("--session-id") + 1]).toBe(S);
    expect(args[args.indexOf("--unit") + 1]).toBe(`devd-session-${S}`);
    expect(s.requests.filter((r) => r.cmd === "claude")).toHaveLength(1);
  });

  test("start with a session id whose status cannot be read is a failed start", async () => {
    const S = "7a1b2c3d-0000-4000-8000-00000000000c";
    const s = setup({
      polls: [
        err<RunError>({ kind: "spawn-failed", executable: "systemctl", detail: "no systemctl" }),
      ],
    });
    const res = await s.runner.start({ ...s.spec(ENGINEER), sessionId: S });
    expect(res.ok).toBe(false);
    expect(res.ok ? "" : res.error.kind).toBe("start-failed");
    expect(s.requests.map((r) => r.cmd)).toEqual(["systemctl"]);
  });

  test("an Engineer's worktree is marked trusted before the launch", async () => {
    const s = setup();
    const config = join(s.home, ".claude.json");
    writeFileSync(
      config,
      JSON.stringify({ projects: { "/other": { hasTrustDialogAccepted: true } } }),
    );
    await s.runner.start(s.spec(ENGINEER));
    expect(JSON.parse(readFileSync(config, "utf8")).projects).toEqual({
      "/other": { hasTrustDialogAccepted: true },
      [join(s.home, "wt")]: { hasTrustDialogAccepted: true },
    });
  });

  const TL: SessionTarget = { role: "tl", project: "p1" };
  const EM: SessionTarget = { role: "em" };
  describe.each([
    ["tl", TL],
    ["em", EM],
  ])("a %s session's clone is marked trusted before it starts or resumes", (_name, target) => {
    const ref = { sessionId: ID, name: "x", runtime: "claude", handle: "u" };

    /** A runner whose launch records the config as it stands when the unit starts. */
    function watched() {
      const atLaunch: Record<string, unknown>[] = [];
      let configPath = "";
      const s = setup({
        reply: (req) => {
          if (req.cmd === "systemd-run")
            atLaunch.push(JSON.parse(readFileSync(configPath, "utf8")));
          return ok(output({ stdout: "active\n" }));
        },
      });
      configPath = join(s.home, ".claude.json");
      return { s, atLaunch, configPath };
    }
    const TRUSTED = { "/work/clone": { hasTrustDialogAccepted: true } };

    test("start", async () => {
      const { s, atLaunch, configPath } = watched();
      writeFileSync(
        configPath,
        JSON.stringify({ theme: "dark", projects: { "/other": { allowedTools: [] } } }),
      );
      const res = await s.runner.start({ ...s.spec(target), cwd: "/work/clone" });
      expect(res.ok).toBe(true);
      expect(s.requests.filter((r) => r.cmd === "systemd-run")).toHaveLength(1);
      // The clone was already trusted when the unit started, and the other keys were kept.
      expect(atLaunch).toEqual([
        { theme: "dark", projects: { "/other": { allowedTools: [] }, ...TRUSTED } },
      ]);
    });

    test("resume", async () => {
      const { s, atLaunch, configPath } = watched();
      writeFileSync(configPath, JSON.stringify({ projects: {} }));
      const res = await s.runner.resume(ref, { ...s.spec(target), cwd: "/work/clone" });
      expect(res.ok).toBe(true);
      expect(atLaunch).toEqual([{ projects: TRUSTED }]);
    });

    test("a config that cannot be read is trust-failed and starts no process", async () => {
      const s = setup();
      // A directory in place of the config file cannot be read as a file.
      mkdirSync(join(s.home, ".claude.json"));
      const started = await s.runner.start(s.spec(target));
      expect(started.ok ? "ok" : started.error.kind).toBe("trust-failed");
      if (!started.ok && started.error.kind === "trust-failed")
        expect(started.error.detail).toContain("cannot read");
      const resumed = await s.runner.resume(ref, s.spec(target));
      expect(resumed.ok ? "ok" : resumed.error.kind).toBe("trust-failed");
      expect(s.requests).toEqual([]);
    });

    test("a missing sandbox does not stop it", async () => {
      const s = setup({ sandbox: RECORDED });
      expect((await s.runner.start(s.spec(target))).ok).toBe(true);
      expect((await s.runner.resume(ref, s.spec(target))).ok).toBe(true);
    });
  });

  test("a launch that fails is an error with systemd-run's message", async () => {
    const s = setup({ reply: () => ok(output({ exitCode: 1, stderr: "Failed to start unit\n" })) });
    expect(await s.runner.start(s.spec({ role: "em" }))).toEqual(
      err({ kind: "start-failed", detail: "Failed to start unit" }),
    );
  });

  test("when the sandbox check passed, an Engineer is refused on a machine without its settings", async () => {
    const s = setup({ sandbox: RECORDED });
    const res = await s.runner.start(s.spec(ENGINEER));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.kind).toBe("sandbox-missing");
    expect(s.requests).toEqual([]);
    expect(existsSync(join(s.home, ".claude.json"))).toBe(false);
    // Other roles do not need the sandbox.
    expect((await s.runner.start(s.spec({ role: "em" }))).ok).toBe(true);
  });

  test("an Engineer starts once the machine has the recorded sandbox settings", async () => {
    const s = setup({ sandbox: RECORDED });
    writeFileSync(
      join(s.home, ".claude", "settings.json"),
      JSON.stringify({ model: "x", sandbox: { enabled: true, allowUnsandboxedCommands: false } }),
    );
    expect((await s.runner.start(s.spec(ENGINEER))).ok).toBe(true);
    writeFileSync(
      join(s.home, ".claude", "settings.json"),
      JSON.stringify({ sandbox: { enabled: true, allowUnsandboxedCommands: true } }),
    );
    expect((await s.runner.start(s.spec(ENGINEER))).ok).toBe(false);
  });

  test("status asks systemd whether the unit is active", async () => {
    const answers: RunOutput[] = [
      output({ stdout: "active\n" }),
      output({ stdout: "inactive\n", exitCode: 3 }),
      output({ stdout: "failed\n", exitCode: 3 }),
    ];
    let asked = 0;
    const s = setup({
      reply: (req) => (req.cmd === "systemctl" ? ok(answers[asked++] ?? output()) : ok(output())),
    });
    // The unit is named by the session id, whatever the recorded handle says.
    const ref = { sessionId: ID, name: "em", runtime: "claude", handle: "unit-a" };
    expect(await s.runner.status(ref)).toEqual(ok("running"));
    expect(await s.runner.status(ref)).toEqual(ok("stopped"));
    expect(await s.runner.status(ref)).toEqual(ok("stopped"));
    expect(s.requests[0]).toMatchObject({
      cmd: "systemctl",
      args: ["--user", "is-active", `devd-session-${ID}`],
    });
    expect(s.requests[0]?.env?.XDG_RUNTIME_DIR).toBe("/run/user/1000");
  });

  test("status counts only inactive, failed and an unknown unit as ended", async () => {
    const answers: [RunOutput, SessionStatus][] = [
      [output({ stdout: "activating\n", exitCode: 3 }), "running"],
      [output({ stdout: "deactivating\n", exitCode: 3 }), "running"],
      [output({ stdout: "reloading\n", exitCode: 3 }), "running"],
      [output({ stdout: "something-new\n", exitCode: 3 }), "running"],
      [output({ stdout: "failed\n", exitCode: 3 }), "stopped"],
      [
        output({ stdout: "", stderr: "Unit x.service could not be found.\n", exitCode: 4 }),
        "stopped",
      ],
    ];
    const ref = { sessionId: ID, name: "em", runtime: "claude", handle: "unit-a" };
    for (const [out, want] of answers) {
      const s = setup({ reply: () => ok(out) });
      expect(await s.runner.status(ref)).toEqual(ok(want));
    }
  });

  test("a failed unit and a unit that is not found are marked gone after two reads 5 s apart", async () => {
    const outputs = [
      output({ stdout: "failed\n", exitCode: 3 }),
      output({ stdout: "", stderr: "Unit x.service could not be found.\n", exitCode: 4 }),
    ];
    for (const out of outputs) {
      const s = setup({ reply: () => ok(out) });
      const opened = Store.open(join(tempDir(), "devd.db"), s.clock);
      if (!opened.ok) throw new Error(opened.error.kind);
      const store = opened.value;
      store.insertSession({
        session_id: ID,
        name: "em",
        role: "em",
        card_id: null,
        project: null,
        machine: "hq",
        runtime: "claude",
        handle: "unit-x",
        cwd: "/w",
        status: "running",
        started_at: 1,
      });
      const row = store.getSession(ID);
      if (row === null) throw new Error("no row");
      const before = s.clock.now();
      const res = await markGone(
        [row],
        { ...s, store, skipDoneCleanup: true },
        "worker.ts:gone-check",
      );
      expect(res.recorded).toEqual([ID]);
      expect(s.clock.now() - before).toBe(5_000);
      // Two reads, then the stop that the gone check now runs confirms the end with a third.
      expect(s.requests.filter((r) => r.args?.[1] === "is-active")).toHaveLength(3);
      expect(store.eventsOfKind("session.exit").at(-1)?.data.reason).toBe("worker.ts:gone-check");
    }
  });

  test("stop stops the session's unit", async () => {
    // A pane that cannot be read gets no exit command: the stop goes straight to systemctl.
    const s = setup({
      reply: (req) => (req.cmd === "tmux" ? ok(output({ exitCode: 1 })) : ok(output())),
    });
    const ref = { sessionId: ID, name: "em", runtime: "claude", handle: "unit-x" };
    expect(await s.runner.stop(ref)).toEqual(ok("stopped"));
    expect(s.requests.map((r) => r.cmd)).toEqual(["tmux", "systemctl"]);
    expect(s.requests[1]).toMatchObject({
      cmd: "systemctl",
      args: ["--user", "stop", `devd-session-${ID}`],
    });
    expect(s.requests[1]?.env?.XDG_RUNTIME_DIR).toBe("/run/user/1000");
  });

  describe("the launch files of a unit", () => {
    const kinds = ["secret", "message", "instructions"];
    const filesOf = (home: string) => kinds.map((k) => join(home, "locks", `${k}-${ID}`));
    const leave = (home: string) => {
      mkdirSync(join(home, "locks"), { recursive: true });
      for (const f of filesOf(home)) writeFileSync(f, "x", { mode: 0o600 });
    };
    const ref = { sessionId: ID, name: "eng:A-1", runtime: "claude", handle: "unit-x" };
    const codexTarget: SessionTarget = {
      role: "engineer",
      card: LinearId.parse("A-1"),
      model: "codex-model",
      launch: { runner: "codex", provider: "openai" },
    };
    const ended = (req: RunRequest) =>
      req.args?.[1] === "is-active"
        ? ok(output({ exitCode: 3, stdout: "inactive\n" }))
        : ok(output());

    test("a start or resume whose unit ends at once leaves no file the unit never read", async () => {
      for (const resume of [false, true]) {
        const s = setup({ codex: ok(output()), reply: ended });
        const spec = s.spec(codexTarget);
        writeFileSync(spec.rolePromptFile, "role");
        const res = resume
          ? await s.runner.resume({ ...ref, runtime: "codex", nativeSessionId: "n-1" }, spec)
          : await s.runner.start(spec);
        expect(res.ok).toBe(false);
        // The stubbed unit reads nothing, so the files the launch wrote are the ones left.
        const left = filesOf(s.home).filter((f) => existsSync(f));
        expect(left).toEqual([]);
      }
    });

    test("a stop that fails while the unit is up keeps the files; a stop that works or finds it ended removes them", async () => {
      const stuck = setup({
        reply: (req) =>
          req.args?.[1] === "stop"
            ? ok(output({ exitCode: 1, stderr: "Job failed\n" }))
            : ok(output({ stdout: "active\n" })),
      });
      leave(stuck.home);
      expect((await stuck.runner.stop(ref)).ok).toBe(false);
      expect(filesOf(stuck.home).every((f) => existsSync(f))).toBe(true);

      const done = setup();
      leave(done.home);
      expect((await done.runner.stop(ref)).ok).toBe(true);
      expect(filesOf(done.home).some((f) => existsSync(f))).toBe(false);

      const gone = setup({
        reply: (req) =>
          req.args?.[1] === "stop"
            ? ok(output({ exitCode: 5, stderr: "not loaded\n" }))
            : ok(output({ exitCode: 3, stdout: "inactive\n" })),
      });
      leave(gone.home);
      expect(await gone.runner.stop(ref)).toEqual(ok("already-ended"));
      expect(filesOf(gone.home).some((f) => existsSync(f))).toBe(false);
    });
  });

  test("stopping a unit that had already ended reports it ended by itself; a unit that stays up is an error", async () => {
    const gone = setup({
      reply: (req) =>
        req.args?.[1] === "stop"
          ? ok(output({ exitCode: 5, stderr: "Unit unit-x.service not loaded.\n" }))
          : ok(output({ exitCode: 3, stdout: "inactive\n" })),
    });
    const ref = { sessionId: ID, name: "em", runtime: "claude", handle: "unit-x" };
    expect(await gone.runner.stop(ref)).toEqual(ok("already-ended"));
    const stuck = setup({
      reply: (req) =>
        req.args?.[1] === "stop"
          ? ok(output({ exitCode: 1, stderr: "Job failed\n" }))
          : ok(output({ stdout: "active\n" })),
    });
    expect(await stuck.runner.stop(ref)).toEqual(
      err({ kind: "stop-failed", detail: "Job failed" }),
    );
  });

  test("detach starts devd in a unit of its own, outside the session's unit, with only the allowlisted variables by name", async () => {
    const s = setup({
      env: {
        PATH: "/home/u/.local/bin:/usr/bin",
        DEVD_SESSION_ID: ID,
        DEVD_ROLE: "engineer",
        DEVD_CARD: "A-1",
        ANTHROPIC_API_KEY: "secret-key-value",
        LINEAR_KEY: "secret-linear-value",
      },
    });
    expect(await s.runner.detach(["done-handoff", "h-1"])).toEqual(ok(undefined));
    // The work slice is capped first, then the unit starts.
    expect(s.requests.map((r) => r.cmd)).toEqual(["systemctl", "systemd-run"]);
    const req = s.requests[1];
    expect(req?.cmd).toBe("systemd-run");
    const args = req?.args ?? [];
    expect(args.slice(0, 3)).toEqual(["--user", "--unit", `devd-detached-${ID}`]);
    expect(args).toContain("--collect");
    expect(args.slice(args.indexOf("--"))).toEqual([
      "--",
      "env",
      "-u",
      "ANTHROPIC_BASE_URL",
      "-u",
      "ANTHROPIC_AUTH_TOKEN",
      "-u",
      "ANTHROPIC_API_KEY",
      "-u",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "-u",
      "DEVD_VERIFIER_STAGING_SECRET_FILE",
      "-u",
      "DEVD_VERIFIER_STAGING_PROOF_TOOLS",
      "devd",
      "done-handoff",
      "h-1",
    ]);
    const passed = args.flatMap((a, i) => (args[i - 1] === "--setenv" ? [a] : []));
    expect(passed.sort()).toEqual([
      "DEVD_HANDOFF_CARD",
      "DEVD_HANDOFF_ROLE",
      "DEVD_HANDOFF_SESSION_ID",
      "HOME",
      "PATH",
      "XDG_RUNTIME_DIR",
    ]);
    expect(req?.env).toMatchObject({
      DEVD_HANDOFF_SESSION_ID: ID,
      DEVD_HANDOFF_ROLE: "engineer",
      DEVD_HANDOFF_CARD: "A-1",
    });
    for (const name of ["DEVD_SESSION_ID", "DEVD_ROLE", "DEVD_CARD"]) {
      expect(passed).not.toContain(name);
      expect(Object.keys(req?.env ?? {})).not.toContain(name);
    }
    expect(JSON.stringify(req)).not.toContain("secret-");
    const noRole = setup({ env: { PATH: "/usr/bin", DEVD_SESSION_ID: ID } });
    await noRole.runner.detach(["done-handoff", "h-1"]);
    expect(JSON.stringify(noRole.requests[0]?.args)).not.toContain("DEVD_HANDOFF_ROLE");
    const failed = setup({ reply: () => ok(output({ exitCode: 1, stderr: "no bus\n" })) });
    expect(await failed.runner.detach(["done"])).toEqual(
      err({ kind: "detach-failed", detail: "no bus" }),
    );
  });

  test("resume launches the same conversation with --resume and the message, in a new unit", async () => {
    const s = setup();
    const spec = { ...s.spec({ role: "tl", project: "p1" }), firstMessage: "carry on with X" };
    const ref = { sessionId: ID, name: "tl:p1", runtime: "claude", handle: `devd-session-${ID}` };
    expect(await s.runner.resume(ref, spec)).toEqual(ok(undefined));
    const plan = claudeLaunch(spec, {
      sessionId: ID,
      model: "claude-opus-5-5",
      resume: true,
      platform: "linux",
      messagePath: join(s.home, "locks", `message-${ID}`),
    });
    expect(s.requests.filter((r) => r.cmd === "systemd-run")).toHaveLength(1);
    // Delegation: the runner runs claudeLaunch's plan as it is.
    expect(s.requests.find((r) => r.cmd === "systemd-run")).toMatchObject({
      cmd: "systemd-run",
      args: plan.args,
      env: plan.env,
    });
    expect(plan.unit).toBe(ref.handle);
    // The request itself, written out, independent of claudeLaunch.
    const sent = s.requests.find((r) => r.cmd === "systemd-run")?.args ?? [];
    expect(sent.slice(0, 3)).toEqual(["--user", "--unit", `devd-session-${ID}`]);
    const args = sent.slice(sent.indexOf("claude") + 1);
    expect(args.slice(0, 6)).toEqual([
      "--resume",
      ID,
      "--system-prompt-snapshot",
      "off",
      "--remote-control",
      "tl:p1",
    ]);
    expect(args).not.toContain("--session-id");
    // The tool flags end before the message.
    expect(args.slice(-23)).toEqual([
      "--disallowedTools",
      "Bash(git push:*)",
      "Bash(gh pr create:*)",
      "Bash(gh pr merge:*)",
      "Bash(git config core.hooksPath:*)",
      "Artifact",
      "SendFeedback",
      "Workflow",
      "AskUserQuestion",
      "ScheduleWakeup",
      "ReportFindings",
      "ReadNotifications",
      "ListAgents",
      "Skill",
      "--tools",
      "Bash",
      "Read",
      "Edit",
      "Write",
      "Agent",
      "--disable-slash-commands",
      "--strict-mcp-config",
      "--",
    ]);
    // The message is in a file the unit reads, not on the command line.
    expect(sent).toContain(join(s.home, "locks", `message-${ID}`));
    expect(sent).not.toContain("carry on with X");
    expect(s.requests[0]?.env).toEqual({
      HOME: s.home,
      PATH: `${s.home}/.local/bin:/usr/bin`,
      XDG_RUNTIME_DIR: "/run/user/1000",
      DISABLE_AUTOUPDATER: "1",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "init.templateDir",
      GIT_CONFIG_VALUE_0: `${s.home}/.devd/git-template/role-tl`,
      DEVD_SESSION_ID: ID,
      DEVD_ROLE: "tl",
      DEVD_PROJECT: "p1",
    });
  });

  describe("a launch that fails with no message reads the unit journal", () => {
    const unitOf = (req: RunRequest | undefined) => {
      const args = req?.args ?? [];
      return args[args.indexOf("--unit") + 1];
    };
    function failing(journal: (req: RunRequest) => Reply, systemd: Partial<RunOutput> = {}) {
      return setup({
        reply: (req) =>
          req.cmd === "journalctl" ? journal(req) : ok(output({ exitCode: 1, ...systemd })),
      });
    }
    const asked = (s: ReturnType<typeof setup>) => s.requests.filter((q) => q.cmd === "journalctl");

    test("the detail carries the journal and the request is exact", async () => {
      const s = failing(() => ok(output({ stdout: "tmux: command too long\n" })));
      const res = await s.runner.start(s.spec(ENGINEER));
      expect(res).toEqual(
        err({ kind: "start-failed", detail: "exit code 1: tmux: command too long" }),
      );
      const systemd = s.requests.find((q) => q.cmd === "systemd-run");
      expect(asked(s)).toHaveLength(1);
      expect(asked(s)[0]).toMatchObject({
        args: ["--user", "-u", unitOf(systemd), "-n", "5", "--no-pager", "-o", "cat"],
        // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
        timeoutMs: 5000,
        purpose: "session: read unit journal",
      });
    });

    test("only the last 5 lines appear", async () => {
      const lines = Array.from({ length: 8 }, (_, i) => `line ${i + 1}`);
      const s = failing(() => ok(output({ stdout: `${lines.join("\n")}\n` })));
      const res = await s.runner.start(s.spec(ENGINEER));
      expect(res).toEqual(
        err({ kind: "start-failed", detail: `exit code 1: ${lines.slice(3).join("\n")}` }),
      );
    });

    test.each([
      [
        "a spawn error",
        (): Reply => err({ kind: "spawn-failed", executable: "journalctl", detail: "ENOENT" }),
      ],
      ["a timeout", () => ok(output({ exitCode: 0, timedOut: true, stdout: "late\n" }))],
      ["a non-zero exit", () => ok(output({ exitCode: 1, stdout: "x\n" }))],
      ["whitespace only", () => ok(output({ stdout: " \n\n" }))],
    ])("%s leaves the detail as it was", async (_name, journal) => {
      const s = failing(journal);
      expect(await s.runner.start(s.spec(ENGINEER))).toEqual(
        err({ kind: "start-failed", detail: "exit code 1" }),
      );
    });

    test("a stderr message, a timeout and a success make no journal call", async () => {
      const boom = failing(() => ok(output({ stdout: "j\n" })), { stderr: "boom\n" });
      expect(await boom.runner.start(boom.spec(ENGINEER))).toEqual(
        err({ kind: "start-failed", detail: "boom" }),
      );
      expect(asked(boom)).toHaveLength(0);
      const slow = failing(() => ok(output({ stdout: "j\n" })), { timedOut: true });
      expect(await slow.runner.start(slow.spec(ENGINEER))).toEqual(
        err({ kind: "start-failed", detail: "timed out" }),
      );
      expect(asked(slow)).toHaveLength(0);
      const fine = setup();
      await fine.runner.start(fine.spec(ENGINEER));
      expect(asked(fine)).toHaveLength(0);
    });

    test("a resume gives the same text as resume-failed", async () => {
      const s = failing(() => ok(output({ stdout: "tmux: command too long\n" })));
      const ref = { sessionId: ID, name: "em", runtime: "claude", handle: "u" };
      expect(await s.runner.resume(ref, s.spec({ role: "em" }))).toEqual(
        err({ kind: "resume-failed", detail: "exit code 1: tmux: command too long" }),
      );
    });
  });

  test("a resume that fails to launch is an error; an Engineer's resume checks the sandbox first", async () => {
    const failing = setup({ reply: () => ok(output({ exitCode: 1, stderr: "Unit exists\n" })) });
    const ref = { sessionId: ID, name: "em", runtime: "claude", handle: "u" };
    expect(await failing.runner.resume(ref, failing.spec({ role: "em" }))).toEqual(
      err({ kind: "resume-failed", detail: "Unit exists" }),
    );
    const sandboxed = setup({ sandbox: RECORDED });
    const res = await sandboxed.runner.resume(ref, sandboxed.spec(ENGINEER));
    expect(res.ok ? "ok" : res.error.kind).toBe("sandbox-missing");
    expect(sandboxed.requests).toEqual([]);
  });

  test("usage reads the session's transcript in the Claude config dir; none yet is null", async () => {
    const s = setup();
    const ref = { sessionId: ID, name: "em", runtime: "claude", handle: "u" };
    expect(await s.runner.usage(ref)).toEqual(ok(null));
    const dir = join(s.home, ".claude", "projects", "-some-cwd");
    mkdirSync(dir, { recursive: true });
    const line = (id: string, n: number) =>
      JSON.stringify({
        type: "assistant",
        message: {
          id,
          usage: {
            input_tokens: n,
            cache_read_input_tokens: 2 * n,
            cache_creation_input_tokens: 3 * n,
            output_tokens: 4 * n,
          },
        },
      });
    writeFileSync(
      join(dir, `${ID}.jsonl`),
      [line("m1", 1), line("m1", 1), line("m2", 10)].join("\n"),
    );
    expect(await s.runner.usage(ref)).toEqual(
      ok({ input_tokens: 11, cache_read_tokens: 22, cache_creation_tokens: 33, output_tokens: 44 }),
    );
    expect(s.requests).toEqual([]);
  });

  test("usage counts the same figures as the audit of the same transcript files", async () => {
    const s = setup();
    const ref = { sessionId: ID, name: "em", runtime: "claude", handle: "u" };
    const projects = join(s.home, ".claude", "projects");
    writeFixture(projects, ID);
    const transcript = await import("../../../src/sessions/claude/transcript.ts");
    expect(transcript.readSessionTranscript).toBeDefined();
    const files = transcript.readSessionTranscript(projects, ID);
    if (files === null) throw new Error("no transcript");
    const { counted } = transcript.auditTranscript(files);
    expect(await s.runner.usage(ref)).toEqual(
      ok({
        input_tokens: counted.input,
        cache_read_tokens: counted.cache_read,
        cache_creation_tokens: counted.cache_creation,
        output_tokens: counted.output,
      }),
    );
    expect(counted).toEqual(COUNTED);
  });

  test("combined transcript measurements match each separate read", async () => {
    const s = setup();
    const ref = { sessionId: ID, name: "em", runtime: "claude", handle: "u" };
    const reader = transcriptReaderOf(s.runner);
    if (reader === null) throw new Error("combined read unavailable");
    expect(await reader.measureTranscript(ref)).toEqual(ok(null));
    writeFixture(join(s.home, ".claude", "projects"), ID);
    const measured = await reader.measureTranscript(ref);
    const segments = segmentReaderOf(s.runner);
    if (segments === null) throw new Error("segment reader unavailable");
    if (!measured.ok || measured.value === null) throw new Error("no combined result");
    expect(await s.runner.usage(ref)).toEqual(ok(measured.value.usage));
    expect(await s.runner.buckets(ref)).toEqual(ok(measured.value.buckets));
    expect(await segments.messages(ref)).toEqual(ok(measured.value.messages));
  });

  /** A clock that moves 7 ms each time it is read, so a measure has a known wall time. */
  class SteppingClock extends FakeClock {
    #reads = 0;
    override now(): number {
      return super.now() + 7 * this.#reads++;
    }
  }

  test("a transcript measure logs its session, bytes read and wall time; no transcript logs nothing", async () => {
    const s = setup({ clock: new SteppingClock(1_000) });
    const ref = { sessionId: ID, name: "em", runtime: "claude", handle: "u" };
    const reader = transcriptReaderOf(s.runner);
    if (reader === null) throw new Error("combined read unavailable");
    const measures = () => s.logger.lines.filter((l) => l.kind === "transcript_measure");
    expect(await reader.measureTranscript(ref)).toEqual(ok(null));
    expect(measures()).toEqual([]);
    const projects = join(s.home, ".claude", "projects");
    writeFixture(projects, ID);
    const transcript = await import("../../../src/sessions/claude/transcript.ts");
    const files = transcript.readSessionTranscript(projects, ID) ?? [];
    expect(files.length).toBeGreaterThan(0);
    const measured = await reader.measureTranscript(ref);
    if (!measured.ok || measured.value === null) throw new Error("no measure");
    expect(await s.runner.usage(ref)).toEqual(ok(measured.value.usage));
    expect(await s.runner.buckets(ref)).toEqual(ok(measured.value.buckets));
    const [line] = measures();
    expect(measures()).toHaveLength(1);
    expect(line).toMatchObject({
      kind: "transcript_measure",
      session: "em",
      files: files.length,
      bytes_read: files.reduce((n, f) => n + Buffer.byteLength(f.text), 0),
      duration_ms: 7,
    });
  });

  test("a log that throws leaves the transcript measure unchanged", async () => {
    const plain = setup();
    const broken = setup({
      logger: {
        log: () => {
          throw new Error("disk full");
        },
      },
    });
    const ref = { sessionId: ID, name: "em", runtime: "claude", handle: "u" };
    for (const s of [plain, broken]) writeFixture(join(s.home, ".claude", "projects"), ID);
    const a = transcriptReaderOf(plain.runner);
    const b = transcriptReaderOf(broken.runner);
    if (a === null || b === null) throw new Error("combined read unavailable");
    // The stage names each home's own paths and inodes, so only the measure is compared.
    const measured = async (r: typeof a) => {
      const m = await r.measureTranscript(ref);
      if (!m.ok || m.value === null) throw new Error("no measure");
      const { usage, buckets, messages } = m.value;
      return { usage, buckets, messages };
    };
    expect(await measured(b)).toEqual(await measured(a));
  });

  const stopped = ok(output({ stdout: "inactive\n", exitCode: 3 }));
  const SYSTEMD_RUNS = (r: { requests: RunRequest[] }) =>
    r.requests.filter((q) => q.cmd === "systemd-run");

  test("a claude that cannot start fails the start before systemd-run, with its stderr", async () => {
    const s = setup({
      version: () => ok(output({ exitCode: 1, stderr: "a\nb\nc\nd\ne\nnode: not found\n" })),
    });
    const res = await s.runner.start(s.spec(ENGINEER));
    expect(res).toEqual(
      err({
        kind: "start-failed",
        detail: "claude cannot start with this PATH: b\nc\nd\ne\nnode: not found",
      }),
    );
    expect(SYSTEMD_RUNS(s)).toEqual([]);
    const version = s.requests.find((q) => q.cmd === "claude");
    // hygiene-allow real-deadline: an expected value, not a wait.
    expect(version).toMatchObject({ args: ["--version"], timeoutMs: 15_000 });
    expect(version?.env?.PATH?.startsWith(`${s.home}/.local/bin:`)).toBe(true);
    expect(version?.env?.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  });

  test("a claude that times out or is missing fails the start", async () => {
    const slow = setup({ version: () => ok(output({ exitCode: null, timedOut: true })) });
    expect(await slow.runner.start(slow.spec(ENGINEER))).toEqual(
      err({ kind: "start-failed", detail: "claude cannot start with this PATH: timed out" }),
    );
    const missing = setup({
      version: () => err({ kind: "spawn-failed", executable: "claude", detail: "ENOENT" }),
    });
    const res = await missing.runner.start(missing.spec(ENGINEER));
    expect(res.ok).toBe(false);
    expect(!res.ok && res.error.kind === "start-failed" && res.error.detail).toContain(
      "claude cannot start with this PATH: could not start claude",
    );
  });

  test("resume runs the same check and leaves nothing launched", async () => {
    const s = setup({ version: () => ok(output({ exitCode: 1, stderr: "node: not found" })) });
    const ref = { sessionId: ID, name: "em", runtime: "claude", handle: "u" };
    expect(await s.runner.resume(ref, s.spec({ role: "em" }))).toEqual(
      err({
        kind: "resume-failed",
        detail: "claude cannot start with this PATH: node: not found",
      }),
    );
    expect(SYSTEMD_RUNS(s)).toEqual([]);
  });

  test("a unit that has ended at the first poll fails the start", async () => {
    const s = setup({ polls: [stopped] });
    const before = s.clock.now();
    expect(await s.runner.start(s.spec(ENGINEER))).toEqual(
      err({ kind: "start-failed", detail: "the session ended within 3 s of starting" }),
    );
    expect(s.clock.now() - before).toBe(1_000);
  });

  test("three live polls succeed after 3 s on the clock", async () => {
    const s = setup();
    const before = s.clock.now();
    expect((await s.runner.start(s.spec(ENGINEER))).ok).toBe(true);
    expect(s.clock.now() - before).toBe(3_000);
    expect(s.requests.filter((q) => q.args?.[1] === "is-active")).toHaveLength(3);
  });

  test("a status error during the polls counts as running, with a warning", async () => {
    const s = setup({
      polls: [err({ kind: "spawn-failed", executable: "systemctl", detail: "no bus" })],
    });
    expect((await s.runner.start(s.spec(ENGINEER))).ok).toBe(true);
    expect(
      s.logger.lines.some(
        (l) => l.kind === "message" && l.level === "warn" && l.text.includes("running"),
      ),
    ).toBe(true);
  });

  test("a poll that never answers is given up after 2 s and counts as running", async () => {
    const s = setup({ polls: ["hang", "hang", "hang"] });
    const before = s.clock.now();
    // Each pending poll waits on a 2 s timer; the helper moves the clock past it.
    const started = await driveClock(s.clock, s.runner.start(s.spec(ENGINEER)), 2_000);
    expect(started.ok).toBe(true);
    expect(s.clock.now() - before).toBeLessThanOrEqual(9_000);
    const polls = s.requests.filter((q) => q.args?.[1] === "is-active");
    expect(polls.map((q) => q.timeoutMs)).toEqual([2_000, 2_000, 2_000]);
    expect(s.logger.lines.filter((l) => l.kind === "message" && l.level === "warn")).toHaveLength(
      3,
    );
  });

  test("resume with a first poll stopped fails and launches in a unit that ended", async () => {
    const s = setup({ polls: [stopped] });
    const ref = { sessionId: ID, name: "em", runtime: "claude", handle: "u" };
    expect(await s.runner.resume(ref, s.spec({ role: "em" }))).toEqual(
      err({ kind: "resume-failed", detail: "the session ended within 3 s of starting" }),
    );
  });

  test("a resume with a secret does not launch when the unit status cannot be read", async () => {
    const s = setup({
      polls: [err({ kind: "spawn-failed", executable: "systemctl", detail: "no bus" })],
    });
    const ref = { sessionId: ID, name: "em", runtime: "claude", handle: "u" };
    const res = await s.runner.resume(ref, { ...s.spec({ role: "em" }), secret: "a".repeat(64) });
    expect(res.ok).toBe(false);
    expect(s.requests.filter((q) => q.cmd === "systemd-run")).toHaveLength(0);
  });

  test("status runs systemctl for no longer than the time it is given", async () => {
    const s = setup();
    const ref = { sessionId: ID, name: "em", runtime: "claude", handle: "u" };
    // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
    await s.runner.status(ref, { timeoutMs: 2_000 });
    await s.runner.status(ref);
    // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
    await s.runner.status(ref, { timeoutMs: 90_000 });
    expect(s.requests.map((q) => q.timeoutMs)).toEqual([2_000, 30_000, 30_000]);
  });

  test("a poll that ignores its timeout and ends late is waited for before the next poll starts", async () => {
    const order: string[] = [];
    const late = () => {
      order.push("poll 1 started");
      return new Promise<Reply>((resolve) => {
        // Ends 5 s on, past the 2 s budget; nothing kills it earlier.
        s.clock.timer(5_000, () => {
          order.push("poll 1 ended");
          resolve(ok(output({ stdout: "active\n" })));
        });
      });
    };
    const s = setup({
      polls: [
        late,
        () => {
          order.push("poll 2 started");
          return Promise.resolve(ok(output({ stdout: "active\n" })));
        },
      ],
    });
    const started = await driveClock(s.clock, s.runner.start(s.spec(ENGINEER)), 1_000);
    expect(started.ok).toBe(true);
    expect(order).toEqual(["poll 1 started", "poll 1 ended", "poll 2 started"]);
  });
});

describe("claude session runner idle", () => {
  const NOW_S = 1_800_000_000;
  const OTHER = "6e1f9a4b-2c3d-4e6f-9a01-b2c3d4e5f607";

  function transcript(dir: string, id: string, ageS: number): void {
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${id}.jsonl`);
    writeFileSync(path, "{}\n");
    // The access time is far newer than the change time: only the change time counts.
    utimesSync(path, NOW_S, NOW_S - ageS);
  }

  async function idleAfter(ageS: number) {
    const s = setup();
    s.clock.advance(NOW_S * 1000 - s.clock.now());
    transcript(join(s.home, ".claude", "projects", "-cwd"), ID, ageS);
    return s.runner.idle({ sessionId: ID, name: "em", runtime: "claude", handle: "u" });
  }

  test("is the whole seconds from the transcript's change time to the injected clock", async () => {
    expect(await idleAfter(60)).toEqual(ok(60));
    expect(await idleAfter(181)).toEqual(ok(181));
    expect(await idleAfter(0)).toEqual(ok(0));
    expect(await idleAfter(60.9)).toEqual(ok(60));
  });

  test("is null before the session has a transcript", async () => {
    const s = setup();
    expect(
      await s.runner.idle({ sessionId: ID, name: "em", runtime: "claude", handle: "u" }),
    ).toEqual(ok(null));
  });

  test("uses only the registered Codex rollout for Codex idle time", async () => {
    const s = setup({ codex: ok(output()) });
    s.clock.advance(NOW_S * 1000 - s.clock.now());
    transcript(join(s.home, ".claude", "projects", "-cwd"), ID, 900);
    const directory = join(s.home, "codex-login", "sessions", "2026", "11", "28");
    transcript(directory, `rollout-2026-11-28T11-00-00-${OTHER}`, 45);
    const ref = {
      sessionId: ID,
      name: "em",
      runtime: "claude",
      handle: "u",
      launchRunner: "codex",
    } satisfies SessionRef;
    expect(await s.runner.idle(ref)).toEqual(ok(null));
    expect(await s.runner.idle({ ...ref, nativeSessionId: ID })).toEqual(ok(null));
    expect(await s.runner.idle({ ...ref, nativeSessionId: OTHER })).toEqual(ok(45));
  });

  test("reads usage and model from the registered Codex conversation", async () => {
    const s = setup({ codex: ok(output()) });
    const directory = join(s.home, "codex-login", "sessions", "2026", "11", "28");
    mkdirSync(directory, { recursive: true });
    const path = join(directory, `rollout-2026-11-28T11-00-00-${OTHER}.jsonl`);
    const timestamp = "2026-11-28T11:00:00Z";
    const line = (type: string, payload: object) => JSON.stringify({ timestamp, type, payload });
    const tokens = line("event_msg", {
      type: "token_count",
      info: {
        total_token_usage: { total_tokens: 30 },
        last_token_usage: { input_tokens: 20, cached_input_tokens: 8, output_tokens: 10 },
      },
    });
    writeFileSync(
      path,
      [
        line("session_meta", { cli_version: "0.172.0" }),
        line("turn_context", { model: "codex-model" }),
        tokens,
        tokens,
        '{"partial":',
      ].join("\n"),
    );
    const ref = {
      sessionId: ID,
      nativeSessionId: OTHER,
      name: "em",
      runtime: "codex",
      handle: "u",
    } satisfies SessionRef;
    const usage = {
      input_tokens: 12,
      output_tokens: 10,
      cache_read_tokens: 8,
      cache_creation_tokens: 0,
    };
    expect(await s.runner.usage(ref)).toEqual(ok(usage));
    expect(await s.runner.usage({ ...ref, nativeSessionId: ID })).toEqual(ok(null));
    expect(await transcriptReaderOf(s.runner)?.measureTranscript(ref)).toEqual(
      ok({
        usage,
        buckets: null,
        messages: [
          {
            id: "codex-30",
            at: Date.parse(timestamp),
            model: "codex-model",
            tool: "codex",
            cli_version: "0.172.0",
            usage,
          },
        ],
      }),
    );
  });

  test("reads the runner's own config dir, and only the asked session's file", async () => {
    const mine = tempDir();
    const s = setup({ env: { CLAUDE_CONFIG_DIR: mine } });
    s.clock.advance(NOW_S * 1000 - s.clock.now());
    transcript(join(mine, "projects", "-cwd"), ID, 30);
    transcript(join(mine, "projects", "-cwd"), OTHER, 500);
    transcript(join(s.home, ".claude", "projects", "-cwd"), ID, 900);
    const before = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(s.home, ".claude");
    try {
      const ref = { sessionId: ID, name: "em", runtime: "claude", handle: "u" };
      expect(await s.runner.idle(ref)).toEqual(ok(30));
    } finally {
      if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = before;
    }
  });
});

/** Every file under `dir` with its text, so a write anywhere in it shows. */
function snapshot(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const name of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    const path = join(dir, name);
    if (statSync(path).isFile()) files[name] = readFileSync(path, "utf8");
  }
  return files;
}

describe("claude session runner once", () => {
  const AB = z.object({ a: z.number(), b: z.number() });
  const USAGE = { input_tokens: 3, output_tokens: 7 };
  const doc = (over: Record<string, unknown> = {}) =>
    JSON.stringify({ structured_output: { a: 1, b: 2 }, usage: USAGE, ...over });
  // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
  const REQ = { prompt: "return a=1, b=2", schema: AB, cwd: "/work", timeoutMs: 90_000 };

  /** A runner without `once` is a failed call, not a crash of the test. */
  async function callOnce(
    runner: SessionRunner,
    req: Parameters<SessionRunner["once"]>[0],
  ): ReturnType<SessionRunner["once"]> {
    try {
      return await runner.once(req);
    } catch (e) {
      return err({ kind: "once-failed", detail: `threw: ${String(e)}` });
    }
  }

  function onceSetup(reply: Reply | ((req: RunRequest) => Reply), env?: Record<string, string>) {
    return setup({
      ...(env === undefined ? {} : { env }),
      // The one-shot call runs `claude`, which setup answers through `version`.
      version: (req) => (typeof reply === "function" ? reply(req) : reply),
    });
  }

  test("parses the captured real output into the value and the complete usage", async () => {
    const fixture = join(import.meta.dir, "../../fixtures/claude/once-output.json");
    // A missing fixture is an empty output, so the test fails by its assertion.
    const stdout = existsSync(fixture) ? readFileSync(fixture, "utf8") : "";
    const s = onceSetup(ok(output({ stdout })));
    const res = await callOnce(s.runner, REQ);
    expect(res).toEqual(
      ok({
        value: { a: 1, b: 2 },
        usage: {
          input_tokens: 2,
          cache_read_tokens: 0,
          cache_creation_tokens: 24459,
          output_tokens: 72,
        },
        model: "claude-sonnet-5-5",
      }),
    );
  });

  test("starts its process with the env the caller adds", async () => {
    let seen: RunRequest | undefined;
    const s = onceSetup((req) => {
      seen = req;
      return ok(output({ stdout: doc() }));
    });
    await callOnce(s.runner, { ...REQ, env: { DEVD_READ_ONLY: "1" } });
    expect(seen?.env?.DEVD_READ_ONLY).toBe("1");
  });

  test("omitted cache counts are 0, and the complete usage is returned", async () => {
    const s = onceSetup(ok(output({ stdout: doc() })));
    expect(await callOnce(s.runner, REQ)).toEqual(
      ok({
        value: { a: 1, b: 2 },
        usage: {
          input_tokens: 3,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
          output_tokens: 7,
        },
      }),
    );
  });

  test("maps each cache count to its own field", async () => {
    const usage = {
      input_tokens: 3,
      output_tokens: 7,
      cache_read_input_tokens: 11,
      cache_creation_input_tokens: 13,
    };
    const s = onceSetup(ok(output({ stdout: doc({ usage }) })));
    expect(await callOnce(s.runner, REQ)).toEqual(
      ok({
        value: { a: 1, b: 2 },
        usage: {
          input_tokens: 3,
          cache_read_tokens: 11,
          cache_creation_tokens: 13,
          output_tokens: 7,
        },
      }),
    );
  });

  const FAILURES: [string, Reply, string][] = [
    ["a timed-out process", ok(output({ exitCode: null, timedOut: true })), "timed out"],
    ["a non-zero exit", ok(output({ exitCode: 1, stderr: "boom" })), "process failed: boom"],
    [
      "a process that cannot start",
      err({ kind: "spawn-failed", executable: "claude", detail: "ENOENT" }),
      "process failed: could not start claude: ENOENT",
    ],
    ["output that is not JSON", ok(output({ stdout: "hello" })), "not JSON"],
    [
      "JSON with no structured result",
      ok(output({ stdout: JSON.stringify({ usage: USAGE, result: "x" }) })),
      "no structured result",
    ],
    [
      "a result that fails the schema",
      ok(output({ stdout: doc({ structured_output: { a: "1", b: 2 } }) })),
      "schema",
    ],
    [
      "usage missing a required count",
      ok(output({ stdout: doc({ usage: { input_tokens: 3 } }) })),
      "usage",
    ],
    [
      "usage with a negative count",
      ok(output({ stdout: doc({ usage: { ...USAGE, cache_read_input_tokens: -1 } }) })),
      "usage",
    ],
    [
      "usage with a fractional count",
      ok(output({ stdout: doc({ usage: { ...USAGE, output_tokens: 1.5 } }) })),
      "usage",
    ],
  ];

  for (const [name, reply, detail] of FAILURES) {
    test(`${name} is once-failed: ${detail}`, async () => {
      const res = await callOnce(onceSetup(reply).runner, REQ);
      expect(!res.ok && res.error.kind).toBe("once-failed");
      expect(!res.ok && res.error.detail.startsWith(detail)).toBe(true);
    });
  }

  test("the failures carry distinct details", async () => {
    const details = new Set<string>();
    for (const [, reply] of FAILURES) {
      const res = await callOnce(onceSetup(reply).runner, REQ);
      if (!res.ok) details.add(res.error.detail.split(":")[0] ?? "");
    }
    // timed out, process failed, not JSON, no structured result, schema, usage
    expect([...details].sort()).toEqual(
      ["not JSON", "no structured result", "process failed", "schema", "timed out", "usage"].sort(),
    );
  });

  test("each request gets its own prompt, schema, cwd and time limit, with the runner's model", async () => {
    const s = onceSetup(ok(output({ stdout: doc() })));
    const other = {
      prompt: "name the colour",
      schema: z.object({ colour: z.string() }),
      cwd: "/elsewhere",
      // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
      timeoutMs: 5_000,
    };
    const schemas = [
      {
        type: "object",
        properties: { a: { type: "number" }, b: { type: "number" } },
        required: ["a", "b"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: { colour: { type: "string" } },
        required: ["colour"],
        additionalProperties: false,
      },
    ];
    await callOnce(s.runner, REQ);
    await callOnce(s.runner, other);
    expect(s.requests).toHaveLength(2);
    for (const [i, r] of [REQ, other].entries()) {
      const req = s.requests[i];
      expect(req?.cmd).toBe("claude");
      const args = req?.args ?? [];
      expect(args).toContain("--print");
      expect(args[args.indexOf("--output-format") + 1]).toBe("json");
      expect(args[args.indexOf("--model") + 1]).toBe("claude-opus-5-5");
      expect(JSON.parse(args[args.indexOf("--json-schema") + 1] ?? "")).toEqual(schemas[i]);
      const at = args.indexOf("--tools");
      expect(args.filter((a) => a === "--tools")).toHaveLength(1);
      expect(args.slice(at, at + 3)).toEqual(["--tools", "Bash", "Read"]);
      expect(args).toContain("--disable-slash-commands");
      expect(args).toContain("--strict-mcp-config");
      expect(req?.stdin).toBe(r.prompt);
      expect(req?.cwd).toBe(r.cwd);
      expect(req?.timeoutMs).toBe(r.timeoutMs);
    }
    expect(s.requests[0]?.args).not.toEqual(s.requests[1]?.args);
  });

  test("noBash removes Bash only from the requested one-shot call", async () => {
    const s = onceSetup(ok(output({ stdout: doc() })));
    await callOnce(s.runner, { ...REQ, noBash: true });
    await callOnce(s.runner, REQ);
    const first = s.requests[0]?.args ?? [];
    const second = s.requests[1]?.args ?? [];
    expect(
      first.slice(first.indexOf("--tools"), first.indexOf("--disable-slash-commands")),
    ).toEqual(["--tools", "Read"]);
    expect(
      second.slice(second.indexOf("--tools"), second.indexOf("--disable-slash-commands")),
    ).toEqual(["--tools", "Bash", "Read"]);
  });

  test("noTools gives an empty tool list and loads no settings file", async () => {
    const s = onceSetup(ok(output({ stdout: doc() })));
    await callOnce(s.runner, { ...REQ, noTools: true });
    const args = s.requests[0]?.args ?? [];
    expect(args.slice(args.indexOf("--tools"), args.indexOf("--disable-slash-commands"))).toEqual([
      "--tools",
      "",
      "--setting-sources",
      "",
    ]);
    expect(args).not.toContain("Bash");
    expect(args).not.toContain("Read");
  });

  test("a request with a model passes it to --model; one without passes the session model", async () => {
    const s = onceSetup(ok(output({ stdout: doc() })));
    await callOnce(s.runner, { ...REQ, model: "m-x" });
    await callOnce(s.runner, REQ);
    const models = s.requests.map((r) => (r.args ?? [])[(r.args ?? []).indexOf("--model") + 1]);
    expect(models).toEqual(["m-x", "claude-opus-5-5"]);
  });

  test("the process gets only the allowlisted variables, with ~/.local/bin first", async () => {
    const s = onceSetup(ok(output({ stdout: doc() })));
    const runner = createClaudeRunner({
      clock: s.clock,
      logger: s.logger,
      lockDir: join(s.home, "locks"),
      model: "claude-opus-5-5",
      env: {
        HOME: "/h",
        LANG: "C.UTF-8",
        PATH: "/usr/bin",
        XDG_RUNTIME_DIR: "/run/user/1000",
        ANTHROPIC_API_KEY: "k",
        ZZ_NOT_ALLOWED: "1",
      },
      exec: async (req) => {
        s.requests.push(req);
        return ok(output({ stdout: doc() }));
      },
    });
    await callOnce(runner, REQ);
    expect(s.requests.at(-1)?.env).toEqual({
      HOME: "/h",
      LANG: "C.UTF-8",
      PATH: "/h/.local/bin:/usr/bin",
      XDG_RUNTIME_DIR: "/run/user/1000",
      DISABLE_AUTOUPDATER: "1",
    });
  });

  test("needs no session: no unit, no start, stop, resume or detach, no store row", async () => {
    const s = onceSetup(ok(output({ stdout: doc() })));
    const before = snapshot(s.home);
    const res = await callOnce(s.runner, REQ);
    expect(res.ok).toBe(true);
    expect(s.requests.map((r) => r.cmd)).toEqual(["claude"]);
    expect(s.requests.some((r) => ["systemd-run", "systemctl", "tmux"].includes(r.cmd))).toBe(
      false,
    );
    expect(snapshot(s.home)).toEqual(before);
  });
});

describe("claude session runner: pane", () => {
  const ref = { sessionId: ID, name: "eng:A-1", runtime: "claude", handle: `devd-session-${ID}` };

  test.each([
    [40, "-40"],
    [7, "-7"],
  ])("pane with %d lines runs exactly the tmux capture and returns its text", async (n, start) => {
    const s = setup({ reply: () => ok(output({ stdout: "line\n\n" })) });
    const res = await s.runner.pane(ref, n);
    expect(res).toEqual(ok("line\n\n"));
    expect(s.requests).toHaveLength(1);
    expect(s.requests[0]?.cmd).toBe("tmux");
    expect(s.requests[0]?.args).toEqual([
      ...["-L", `devd-${ID}`, "capture-pane", "-p", "-J", "-t", `devd-${ID}`, "-S", start],
    ]);
  });

  test("a styled pane read adds -e to the capture", async () => {
    const s = setup({ reply: () => ok(output({ stdout: "x" })) });
    await s.runner.pane(ref, 40, { styled: true });
    expect(s.requests[0]?.args).toEqual([
      ...["-L", `devd-${ID}`, "capture-pane", "-e", "-p", "-J", "-t", `devd-${ID}`, "-S", "-40"],
    ]);
  });

  test("pane runs tmux for no longer than the time it is given", async () => {
    const s = setup({ reply: () => ok(output({ stdout: "x" })) });
    await s.runner.pane(ref, 40);
    // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
    await s.runner.pane(ref, 40, { timeoutMs: 3_000 });
    // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
    await s.runner.pane(ref, 40, { styled: true, timeoutMs: 90_000 });
    await s.runner.pane(ref, 40, { timeoutMs: 0 });
    expect(s.requests.map((q) => q.timeoutMs)).toEqual([10_000, 3_000, 10_000, 1]);
  });

  test("a failed tmux read is a pane-failed error with tmux's message", async () => {
    const s = setup({ reply: () => ok(output({ exitCode: 1, stderr: "no server running\n" })) });
    const res = await s.runner.pane(ref, 40);
    expect(res).toEqual(err({ kind: "pane-failed", detail: "no server running", gone: true }));
  });

  test("tmux that cannot run is a pane-failed error, not an empty pane", async () => {
    const s = setup({
      reply: () => err({ kind: "spawn-failed", executable: "tmux", detail: "ENOENT" }),
    });
    const res = await s.runner.pane(ref, 40);
    expect(res.ok).toBe(false);
    expect(res.ok ? null : res.error.kind).toBe("pane-failed");
    expect(res.ok ? null : res.error).not.toHaveProperty("gone");
  });

  test.each([
    "no server running on /run/x",
    "can't find pane: devd-x",
    "error connecting to /run/x",
  ])("tmux saying %p marks the pane as gone", async (said) => {
    const s = setup({ reply: () => ok(output({ exitCode: 1, stderr: `${said}\n` })) });
    const res = await s.runner.pane(ref, 40);
    expect(res).toEqual(err({ kind: "pane-failed", detail: said, gone: true }));
  });

  test("the captured text is not logged, and no key is sent", async () => {
    const sentinel = `SENTINEL-${crypto.randomUUID()}`;
    const s = setup({ reply: () => ok(output({ stdout: `${sentinel}\n` })) });
    await s.runner.pane(ref, 40);
    expect(JSON.stringify(s.logger.lines)).not.toContain(sentinel);
    expect(s.requests.some((r) => r.args?.includes("send-keys"))).toBe(false);
  });
});

describe("claude session runner first message file", () => {
  test("the runner writes the exact first message, mode 600, before the unit starts, on start and resume", async () => {
    const message = "first\n\n  $HOME é\n";
    for (const resume of [false, true]) {
      const seen: { content: string; mode: number }[] = [];
      const s = setup({
        reply: (req) => {
          const path = req.args?.find((a) => a.includes("message-"));
          if (req.cmd === "systemd-run" && path !== undefined)
            seen.push({ content: readFileSync(path, "utf8"), mode: statSync(path).mode & 0o777 });
          return ok(output());
        },
      });
      const spec = { ...s.spec(ENGINEER), firstMessage: message };
      const ref = { sessionId: ID, name: "eng", runtime: "claude", handle: "unit-x" };
      const res = resume ? await s.runner.resume(ref, spec) : await s.runner.start(spec);
      expect(res.ok).toBe(true);
      expect(seen).toEqual([{ content: message, mode: 0o600 }]);
    }
  });
});

describe("claude session runner message file left behind", () => {
  test("a message file from an earlier launch is replaced with mode 600", async () => {
    const seen: { content: string; mode: number }[] = [];
    const s = setup({
      reply: (req) => {
        const path = req.args?.find((a) => a.includes("message-"));
        if (req.cmd === "systemd-run" && path !== undefined)
          seen.push({ content: readFileSync(path, "utf8"), mode: statSync(path).mode & 0o777 });
        return ok(output());
      },
    });
    mkdirSync(join(s.home, "locks"));
    const old = join(s.home, "locks", `message-${ID}`);
    writeFileSync(old, "old prompt");
    // The process umask may have cleared bits at creation: set the broad mode itself.
    chmodSync(old, 0o644);
    expect(statSync(old).mode & 0o777).toBe(0o644);
    const ref = { sessionId: ID, name: "eng", runtime: "claude", handle: "unit-x" };
    const res = await s.runner.resume(ref, { ...s.spec(ENGINEER), firstMessage: "new prompt" });
    expect(res.ok).toBe(true);
    expect(seen).toEqual([{ content: "new prompt", mode: 0o600 }]);
  });
});

describe("the command cut of a Claude one-shot call", () => {
  const AB = z.object({ a: z.number(), b: z.number() });
  const stdout = JSON.stringify({
    structured_output: { a: 1, b: 2 },
    usage: { input_tokens: 3, output_tokens: 7 },
  });

  function runner(proc: FakeProc, killed: number[], clock: FakeClock, pastLine: boolean) {
    const home = tempDir();
    return createClaudeRunner({
      clock,
      logger: new MemoryLogger(clock),
      lockDir: join(home, "locks"),
      procDir: proc.dir,
      killPid: (pid) => killed.push(pid),
      model: "claude-opus-5-5",
      env: { HOME: home },
      exec: async (_req, deps) => {
        deps.onSpawn?.(100);
        clock.advance(pastLine ? 6_500 : 1_000);
        return ok(output({ stdout }));
      },
    });
  }
  // hygiene-allow real-deadline: the fake clock moves the call; nothing waits on it.
  const req = { prompt: "p", schema: AB, cwd: "/work", timeoutMs: 9_000 };

  test("a command still running at two thirds of the call is killed, and no timer stays", async () => {
    const clock = new FakeClock(0);
    const proc = new FakeProc();
    commandTree(proc);
    const killed: number[] = [];
    const res = await runner(proc, killed, clock, true).once(req);
    expect(res.ok).toBe(true);
    expect([...new Set(killed)].sort()).toEqual([200, 201, 202]);
    expect(clock.pendingTimers()).toBe(0);
  });

  test("a call that ends before the line with no command kills nothing", async () => {
    const clock = new FakeClock(0);
    const proc = new FakeProc();
    proc.set(100, { ppid: 1, pgrp: 100, session: 100 });
    const killed: number[] = [];
    const res = await runner(proc, killed, clock, false).once(req);
    expect(res.ok).toBe(true);
    expect(killed).toEqual([]);
    expect(clock.pendingTimers()).toBe(0);
  });

  function traced(traceDir: string, out: Partial<RunOutput>, clock: FakeClock) {
    const home = tempDir();
    const proc = new FakeProc();
    proc.set(100, { ppid: 1, pgrp: 100, session: 100, name: "claude" });
    return createClaudeRunner({
      clock,
      logger: new MemoryLogger(clock),
      lockDir: join(home, "locks"),
      procDir: proc.dir,
      killPid: () => undefined,
      traceDir,
      model: "claude-opus-5-5",
      env: { HOME: home },
      exec: async (_req, deps) => {
        deps.onSpawn?.(100);
        clock.advance(8_000);
        return ok(output({ pid: 100, ...out }));
      },
    });
  }

  test("a timed-out call keeps a trace of samples only; a good call keeps none", async () => {
    const dir = tempDir();
    const res = await traced(
      dir,
      { exitCode: null, timedOut: true, stdout: "" },
      new FakeClock(0),
    ).once(req);
    expect(res).toEqual(err({ kind: "once-failed", detail: "timed out" }));
    const names = readdirSync(dir);
    expect(names).toHaveLength(1);
    const t = JSON.parse(readFileSync(join(dir, names[0] ?? ""), "utf8"));
    expect(t).toMatchObject({ runtime: "claude", outcome: "timeout", last_event: null });
    expect(t.events.total).toBe(0);
    expect(t.samples.rows.length).toBeGreaterThan(0);
    const good = tempDir();
    expect((await traced(good, { stdout }, new FakeClock(0)).once(req)).ok).toBe(true);
    expect(readdirSync(good)).toEqual([]);
  });

  test("an exec that throws keeps an error trace and throws the same error", async () => {
    const dir = tempDir();
    const home = tempDir();
    const clock = new FakeClock(0);
    const boom = new Error("exec broke");
    const r = createClaudeRunner({
      clock,
      logger: new MemoryLogger(clock),
      lockDir: join(home, "locks"),
      procDir: new FakeProc().dir,
      killPid: () => undefined,
      traceDir: dir,
      model: "claude-opus-5-5",
      env: { HOME: home },
      // Not async: it calls onSpawn and throws before it returns a promise.
      exec: (_req, deps) => {
        deps.onSpawn?.(100);
        throw boom;
      },
    });
    await expect(r.once(req)).rejects.toBe(boom);
    // The sweeps stopped: no timer is left.
    expect(clock.pendingTimers()).toBe(0);
    const names = readdirSync(dir);
    expect(names).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(dir, names[0] ?? ""), "utf8")).outcome).toBe("error");
  });
});
