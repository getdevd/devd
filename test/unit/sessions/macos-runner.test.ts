import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import { createMacosRunner } from "../../../src/sessions/macos/runner.ts";
import type { SessionRef, SessionSpec } from "../../../src/sessions/runner.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The modules load inside the test, so a base without them fails by assertion, not by a load error. */
async function loadLaunch() {
  const mod = await import("../../../src/sessions/macos/launch.ts").catch(() => null);
  const fn = mod?.macosLaunch;
  expect(fn).toBeDefined();
  if (fn === undefined) throw new Error("macosLaunch is missing");
  return fn;
}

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

// Captured on macOS with `ps -o lstart= -p $$`; no environment or credentials captured.
const LSTART = readFileSync(
  new URL("../../fixtures/macos-lstart.txt", import.meta.url),
  "utf8",
).trim();
const PROCESS_SECRET = "12".repeat(32);
const HASH = hashSessionSecret(PROCESS_SECRET);
const PROCESS_LINE = `${LSTART} claude DEVD_SESSION_ID=${ID} DEVD_SESSION_SECRET=${PROCESS_SECRET}`;
const STRICT_REF: SessionRef = { ...REF, startedAtMs: 123, attemptHash: HASH };

// A home the runner can write: it makes the clone mark template there before it launches.
const HOME = tempDir();
// The launches make the folder again after a test removed it: remove it at the end.
afterAll(() => rmSync(HOME, { recursive: true, force: true }));
const SPEC: SessionSpec = {
  target: { role: "engineer", card: LinearId.parse("A-1") },
  cwd: "/repo/.devd/worktrees/A-1",
  rolePromptFile: "/home/u/.devd/roles/engineer.md",
  firstMessage: "Start card A-1.",
  sessionId: ID,
  env: {
    HOME,
    PATH: "/usr/bin:/bin",
    ANTHROPIC_API_KEY: "api-key-value",
    CLAUDE_CODE_OAUTH_TOKEN: "oauth-token-value",
  },
  tools: { mcpServers: {}, allowedTools: [] },
};

const CREDENTIALS = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
];

const out = (exitCode: number | null, stderr = "", timedOut = false): Result<RunOutput, RunError> =>
  ok({
    pid: 1,
    exitCode,
    signal: null,
    timedOut,
    stdout: "",
    stderr,
    truncated: false,
    durationMs: 1,
  });

async function setup(result: Result<RunOutput, RunError>) {
  const createMacosRunner = await loadRunner();
  const clock = new FakeClock(0);
  const requests: RunRequest[] = [];
  const runner = createMacosRunner({
    clock,
    logger: new MemoryLogger(clock),
    lockDir: join(tempDir(), "locks"),
    model: "claude-opus-5-5",
    env: { HOME: "/Users/u" },
    exec: async (req) => {
      // The process listing is not under test here: it finds no session process.
      if (req.cmd === "ps") return out(0);
      // Nor is the tmux tree: the server pid read finds no server.
      if (req.args?.[2] === "display-message") return out(1, "no server running on /var/sock");
      requests.push(req);
      return result;
    },
  });
  return { runner, requests };
}

test("proves launch absence only after the exact terminal socket and process scans", async () => {
  const absent = await setup(out(1, "no server running on the launch socket"));
  expect(await absent.runner.attemptUnitAbsent?.(ID)).toBe(true);
  expect(absent.requests[0]?.args).toEqual(["-L", HANDLE, "list-sessions"]);
  const active = await setup(out(0));
  expect(await active.runner.attemptUnitAbsent?.(ID)).toBe(false);
  const unreadable = await setup(out(1, "permission denied"));
  expect(await unreadable.runner.attemptUnitAbsent?.(ID)).toBe(false);
});

describe("launch plan", () => {
  const planOf = async () =>
    (await loadLaunch())(SPEC, { sessionId: ID, model: "claude-opus-5-5" });

  test("starts a detached tmux server on the session's own socket", async () => {
    const plan = await planOf();
    expect(plan.cmd).toBe("tmux");
    expect(plan.args.slice(0, 9)).toEqual([
      "-L",
      HANDLE,
      "new-session",
      "-d",
      "-s",
      HANDLE,
      "-c",
      SPEC.cwd,
      "--",
    ]);
    const unsets = [
      ...CREDENTIALS,
      "DEVD_VERIFIER_STAGING_SECRET_FILE",
      "DEVD_VERIFIER_STAGING_PROOF_TOOLS",
      "TMUX",
      "TMUX_PANE",
    ].flatMap((name) => ["-u", name]);
    const at = plan.args.indexOf("env");
    expect(plan.args.slice(at, at + 1 + unsets.length)).toEqual(["env", ...unsets]);
    expect(plan.args[at + 1 + unsets.length]).toBe("claude");
    expect(plan.args).toContain("ANTHROPIC_API_KEY");
    expect(plan.args[plan.args.indexOf("ANTHROPIC_API_KEY") - 1]).toBe("-u");
  });

  test("uses no systemd-run and keeps credentials out of the env", async () => {
    const plan = await planOf();
    expect(JSON.stringify(plan)).not.toContain("systemd-run");
    for (const name of CREDENTIALS) expect(plan.env).not.toHaveProperty(name);
    expect(plan.env.DEVD_SESSION_ID).toBe(ID);
    expect(plan.env.DEVD_CARD).toBe("A-1");
    expect(plan.handle).toBe(HANDLE);
  });
});

describe("strict macOS liveness", () => {
  function strictSetup(
    observe: (
      req: RunRequest,
      signal: AbortSignal | undefined,
    ) => Promise<Result<RunOutput, RunError>> = async (req) =>
      ran(0, req.cmd === "ps" ? PROCESS_LINE : "321 0"),
  ) {
    const clock = new FakeClock();
    const lockDir = tempDir();
    const calls: RunRequest[] = [];
    writeFileSync(join(lockDir, `members-${ID}-${HASH}`), `321 ${LSTART}\n`);
    const runner = createMacosRunner({
      probeCurrent: () => true,
      clock,
      logger: new MemoryLogger(clock),
      lockDir,
      model: "unused",
      env: { PATH: "/configured/bin", TMPDIR: "/configured/tmp", LC_ALL: "other" },
      exec: async (req, deps) => {
        calls.push(req);
        return observe(req, deps.signal);
      },
    });
    return { clock, lockDir, calls, runner };
  }

  test("matches the attempt's live process start and exact tmux target under one deadline", async () => {
    const s = strictSetup(async (req) => {
      s.clock.advance(25);
      return ran(0, req.cmd === "ps" ? PROCESS_LINE : "321 0");
    });
    expect(await s.runner.probeLive?.(STRICT_REF, { timeoutMs: 100 })).toEqual(ok(true));
    expect(s.calls.map((r) => [r.cmd, r.args, r.timeoutMs])).toEqual([
      ["ps", ["-E", "-ww", "-o", "lstart=,command=", "-p", "321"], 100],
      [
        "tmux",
        [
          "-L",
          HANDLE,
          "has-session",
          "-t",
          `=${HANDLE}`,
          ";",
          "display-message",
          "-p",
          "-t",
          `=${HANDLE}`,
          "#{pane_pid} #{pane_dead}",
        ],
        75,
      ],
    ]);
    expect(s.calls.map((r) => r.env)).toEqual([
      { PATH: "/configured/bin", TMPDIR: "/configured/tmp", LC_ALL: "C" },
      { PATH: "/configured/bin", TMPDIR: "/configured/tmp", LC_ALL: "C" },
    ]);
    expect(s.clock.pendingTimers()).toBe(0);
  });

  test("missing, old, malformed or ambiguous registry evidence never reaches ps or tmux", async () => {
    const s = strictSetup();
    for (const content of [
      "",
      "garbage",
      `321 ${LSTART}\n322 ${LSTART}\n`,
      `321 ${LSTART}\ngarbage\n`,
      "321 unreadable\n",
    ]) {
      writeFileSync(join(s.lockDir, `members-${ID}-${HASH}`), content);
      const res = await s.runner.probeLive?.(STRICT_REF, { timeoutMs: 100 });
      expect(res?.ok && res.value).not.toBe(true);
    }
    // A live old attempt's registry cannot satisfy a different run of the same session.
    expect(
      await s.runner.probeLive?.(
        { ...STRICT_REF, attemptHash: "b".repeat(64) },
        { timeoutMs: 100 },
      ),
    ).toEqual(ok(false));
    expect(s.calls).toEqual([]);
  });

  test("a reused PID with the same start second needs the live pane's own process", async () => {
    for (const pane of ["999 0", "321 1", "", "321 0\n999 0"]) {
      const s = strictSetup(async (req) => ran(0, req.cmd === "ps" ? PROCESS_LINE : pane));
      expect(await s.runner.probeLive?.(STRICT_REF, { timeoutMs: 100 })).toEqual(ok(false));
      expect(s.calls.map((r) => r.cmd)).toEqual(["ps", "tmux"]);
    }
  });

  test("a replacement in the same pane, PID and start second needs the current process secret", async () => {
    for (const env of [
      `DEVD_SESSION_ID=${ID}`,
      `DEVD_SESSION_ID=${ID} DEVD_SESSION_SECRET=${"34".repeat(32)}`,
      `DEVD_SESSION_ID=another-session DEVD_SESSION_SECRET=${PROCESS_SECRET}`,
    ]) {
      const s = strictSetup(async (req) =>
        ran(
          0,
          req.cmd === "ps"
            ? req.args?.includes("lstart=,command=")
              ? `${LSTART} claude ${env}`
              : LSTART
            : "321 0",
        ),
      );
      expect(await s.runner.probeLive?.(STRICT_REF, { timeoutMs: 100 })).toEqual(ok(false));
      expect(s.calls.map((r) => r.cmd)).toEqual(["ps"]);
    }
  });

  test("PID reuse, absent process, malformed ps and absent pane fail closed", async () => {
    for (const ps of [
      ran(0, ""),
      ran(0, "Mon Nov  9 09:55:31 2026"),
      ran(1),
      ran(0, "unreadable"),
    ]) {
      const s = strictSetup(async () => ps);
      expect(await s.runner.probeLive?.(STRICT_REF, { timeoutMs: 100 })).toEqual(ok(false));
      expect(s.calls.map((r) => r.cmd)).toEqual(["ps"]);
    }
    const s = strictSetup(async (req) => (req.cmd === "ps" ? ran(0, PROCESS_LINE) : ran(1)));
    expect(await s.runner.probeLive?.(STRICT_REF, { timeoutMs: 100 })).toEqual(ok(false));
    expect(s.calls.map((r) => r.cmd)).toEqual(["ps", "tmux"]);
  });

  test.each(["ps", "tmux"])(
    "abort during %s settles that read and rejects late success",
    async (stage) => {
      let settled = false;
      const controller = new AbortController();
      const s = strictSetup(async (req, signal) => {
        if (req.cmd !== stage) return ran(0, PROCESS_LINE);
        controller.abort();
        expect(signal?.aborted).toBe(true);
        settled = true;
        return ran(0, req.cmd === "ps" ? PROCESS_LINE : "321 0");
      });
      expect(
        await s.runner.probeLive?.(STRICT_REF, { timeoutMs: 100, signal: controller.signal }),
      ).toMatchObject({ ok: false });
      expect(settled).toBe(true);
      expect(s.calls).toHaveLength(stage === "ps" ? 1 : 2);
      expect(s.clock.pendingTimers()).toBe(0);
    },
  );

  test("expiry after the first read never starts the second and pre-abort starts neither", async () => {
    const s = strictSetup(async () => {
      s.clock.advance(100);
      return ran(0, LSTART);
    });
    expect(await s.runner.probeLive?.(STRICT_REF, { timeoutMs: 100 })).toMatchObject({ ok: false });
    expect(s.calls.map((r) => r.cmd)).toEqual(["ps"]);
    const controller = new AbortController();
    controller.abort();
    expect(
      await s.runner.probeLive?.(STRICT_REF, { timeoutMs: 100, signal: controller.signal }),
    ).toMatchObject({ ok: false });
    expect(s.calls).toHaveLength(1);
  });
});

describe("start", () => {
  test("runs the launch plan and returns the handle", async () => {
    const s = await setup(out(0));
    const res = await s.runner.start(SPEC);
    expect(res).toEqual(ok({ sessionId: ID, name: "eng:A-1", runtime: "claude", handle: HANDLE }));
    expect(s.requests).toHaveLength(4); // the start, then three startup polls
    const sent = s.requests[0]?.args ?? [];
    const membersPath = sent[sent.indexOf("devd-register") + 1];
    expect(membersPath).toMatch(new RegExp(`/members-${ID}$`));
    const plan = (await loadLaunch())(SPEC, {
      sessionId: ID,
      model: "claude-opus-5-5",
      membersPath: membersPath ?? "",
    });
    // The runner starts tmux through a shell that writes its stderr to the session's log.
    expect(s.requests[0]?.cmd).toBe("/bin/sh");
    expect(s.requests[0]?.args?.slice(3)).toEqual(plan.args);
    expect(s.requests[0]?.env).toEqual(plan.env);
    expect(s.requests[0]?.env).toMatchObject({
      DEVD_SESSION_ID: ID,
      DEVD_ROLE: "engineer",
      DEVD_CARD: "A-1",
      HOME,
    });
    expect(s.requests[0]?.env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(s.requests[0]?.args?.slice(3, 11)).toEqual([
      "-L",
      HANDLE,
      "new-session",
      "-d",
      "-s",
      HANDLE,
      "-c",
      SPEC.cwd,
    ]);
  });

  test("a spawn that exits 1 gives start-failed with the code and stderr, no handle", async () => {
    const res = await (await setup(out(1, "duplicate session"))).runner.start(SPEC);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.kind).toBe("start-failed");
    expect(res.error.detail).toContain("1");
    expect(res.error.detail).toContain("duplicate session");
  });
});

describe("status", () => {
  const status = async (r: Result<RunOutput, RunError>) => (await setup(r)).runner.status(REF);

  test("has-session exit 0 is running", async () => {
    const s = await setup(out(0));
    expect(await s.runner.status(REF)).toEqual(ok("running"));
    expect(s.requests[0]?.args).toEqual(["-L", HANDLE, "has-session", "-t", HANDLE]);
  });

  for (const text of [
    "no server running on /var/sock/devd-x",
    "error connecting to /var/sock/devd-x (No such file or directory)",
    "can't find session: devd-x",
  ])
    test(`exit 1 with "${text.slice(0, 20)}" is stopped`, async () => {
      expect(await status(out(1, text))).toEqual(ok("stopped"));
    });

  test("a timeout is status-failed", async () => {
    const res = await status(out(null, "", true));
    expect(res.ok === false && res.error.kind).toBe("status-failed");
  });

  for (const text of ["error connecting to /var/sock/x (Permission denied)", "something odd"])
    test(`exit 1 with "${text.slice(0, 20)}" is status-failed`, async () => {
      const res = await status(out(1, text));
      expect(res.ok === false && res.error.kind).toBe("status-failed");
    });

  test("a spawn failure is status-failed", async () => {
    const res = await status(err({ kind: "spawn-failed", executable: "tmux", detail: "ENOENT" }));
    expect(res.ok === false && res.error.kind).toBe("status-failed");
  });
});

describe("stop", () => {
  const stop = async (r: Result<RunOutput, RunError>) => (await setup(r)).runner.stop(REF);

  test("kill-server exit 0 is stopped", async () => {
    const s = await setup(out(0));
    expect(await s.runner.stop(REF)).toEqual(ok("stopped"));
    expect(s.requests.at(-1)?.args).toEqual(["-L", HANDLE, "kill-server"]);
  });

  for (const text of [
    "no server running on /var/sock/x",
    "error connecting to /var/sock/x (No such file or directory)",
  ])
    test(`exit 1 with "${text.slice(0, 20)}" is already-ended`, async () => {
      expect(await stop(out(1, text))).toEqual(ok("already-ended"));
    });

  test("a timeout is stop-failed", async () => {
    const res = await stop(out(null, "", true));
    expect(res.ok === false && res.error.kind).toBe("stop-failed");
  });

  test("a permission error is stop-failed", async () => {
    const res = await stop(out(1, "error connecting to /var/sock/x (Permission denied)"));
    expect(res.ok === false && res.error.kind).toBe("stop-failed");
  });
});
