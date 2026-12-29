import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import { claudeLaunch } from "../../../src/sessions/claude/launch.ts";
import { createMacosRunner } from "../../../src/sessions/macos/runner.ts";
import type { SessionRef, SessionSpec } from "../../../src/sessions/runner.ts";
import { stopContextLimit } from "../../../src/tick/context-limit.ts";
import { MIN, SPEND_NOW, spendRig } from "../../helpers/spend-rig.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "s-1";
const REF: SessionRef = { sessionId: ID, name: "eng:A-1", runtime: "claude", handle: `devd-${ID}` };
const SPEC: SessionSpec = {
  target: { role: "engineer", card: LinearId.parse("A-1") },
  cwd: "/repo/.devd/worktrees/A-1",
  rolePromptFile: "/home/u/.devd/roles/engineer.md",
  firstMessage: "Start card A-1.",
  sessionId: ID,
  env: { HOME: "/Users/u", PATH: "/usr/bin:/bin" },
  tools: { mcpServers: {}, allowedTools: [] },
};

const out: Result<RunOutput, RunError> = ok({
  pid: 1,
  exitCode: 0,
  signal: null,
  timedOut: false,
  stdout: "",
  stderr: "",
  truncated: false,
  durationMs: 1,
});

/** The conversation arguments: the flag, its id and the snapshot flag, as `claude` gets them. */
function conversationArgs(plan: readonly string[]): string[] {
  // The Linux plan quotes the claude command into one shell string; split and unquote it.
  const args = plan.flatMap((a) => a.split(/\s+/).map((w) => w.replace(/^'(.*)'$/, "$1")));
  const at = args.findIndex((a) => a === "--session-id" || a === "--resume");
  expect(at).toBeGreaterThan(-1);
  const snapshot = args.indexOf("--system-prompt-snapshot");
  return [
    ...args.slice(at, at + 2),
    ...(snapshot === -1 ? [] : args.slice(snapshot, snapshot + 2)),
  ];
}

/** The macOS runner behind a fake exec; `requests` holds each command it ran. */
function macosRunner() {
  const clock = new FakeClock(0);
  const requests: RunRequest[] = [];
  const dir = tempDir();
  const runner = createMacosRunner({
    clock,
    logger: new MemoryLogger(clock),
    lockDir: join(dir, "locks"),
    model: "claude-opus-5-5",
    env: { HOME: dir },
    exec: async (req) => {
      requests.push(req);
      return out;
    },
  });
  const started = () => requests.filter((r) => r.cmd === "/bin/sh").at(-1)?.args ?? [];
  const env = () => requests.filter((r) => r.cmd === "/bin/sh").at(-1)?.env ?? {};
  return { runner, started, env, spec: { ...SPEC, env: { HOME: dir, PATH: "/usr/bin:/bin" } } };
}

describe("a macOS resume and its conversation", () => {
  test("C1: a new conversation builds --session-id and keeps the session's own names", async () => {
    const s = macosRunner();
    await s.runner.resume(REF, { ...s.spec, newConversationId: "c-2" });
    const args = s.started();
    expect(args[args.indexOf("--session-id") + 1]).toBe("c-2");
    expect(args).not.toContain("--resume");
    expect(args).not.toContain("--system-prompt-snapshot");
    expect(args).not.toContain(ID);
    expect(args.slice(3, 9)).toEqual(["-L", `devd-${ID}`, "new-session", "-d", "-s", `devd-${ID}`]);
    expect(s.env().DEVD_SESSION_ID).toBe(ID);
  });

  test("C2: a resume continues the stored conversation of the session", async () => {
    const s = macosRunner();
    expect(await s.runner.resume({ ...REF, conversationId: "c-2" }, s.spec)).toEqual(ok(undefined));
    expect(conversationArgs(s.started())).toEqual([
      "--resume",
      "c-2",
      "--system-prompt-snapshot",
      "off",
    ]);
  });

  test("C3: a session with no stored conversation resumes by its session id", async () => {
    const s = macosRunner();
    expect(await s.runner.resume(REF, s.spec)).toEqual(ok(undefined));
    expect(conversationArgs(s.started())).toEqual([
      "--resume",
      ID,
      "--system-prompt-snapshot",
      "off",
    ]);
  });

  test("a resume with a new conversation starts it through the runner", async () => {
    const s = macosRunner();
    await s.runner.resume(
      { ...REF, conversationId: "c-1" },
      { ...s.spec, newConversationId: "c-2" },
    );
    expect(conversationArgs(s.started())).toEqual(["--session-id", "c-2"]);
  });

  test("C4: the macOS conversation arguments equal the Linux ones", async () => {
    const stored: SessionRef = { ...REF, conversationId: "c-1" };
    const cases = [
      { spec: { ...SPEC, newConversationId: "c-2" }, linux: { conversationId: "c-2" } },
      { spec: SPEC, linux: { resume: true, conversationId: "c-1" } },
    ];
    for (const { spec, linux } of cases) {
      const s = macosRunner();
      await s.runner.resume(stored, { ...spec, env: s.spec.env });
      const plan = claudeLaunch(spec, { sessionId: ID, model: "m", ...linux });
      expect(conversationArgs(s.started())).toEqual(conversationArgs(plan.args));
    }
  });

  test("C5: a tick restart at the context limit starts the new conversation on macOS", async () => {
    const r = spendRig({ engineer: { max_context_tokens: 400_000 } });
    const mac = macosRunner();
    const id = r.session("eng:C-1", "engineer", "C-1");
    r.store.recordSegmentMessages(id, [
      {
        id: "big",
        model: "m-lo",
        tool: "claude",
        cli_version: "1",
        at: SPEND_NOW - MIN,
        usage: {
          input_tokens: 0,
          cache_read_tokens: 450_000,
          cache_creation_tokens: 0,
          output_tokens: 0,
        },
      },
    ]);
    r.runner.resume = async (s: SessionRef, spec?: SessionSpec) => {
      const res = await mac.runner.resume(s, { ...mac.spec, ...spec });
      return res.ok ? ok(undefined) : res;
    };
    await stopContextLimit(r.ctx(), "p");
    const start = r.store.eventsOfKind("engineer.conversation-start").at(-1);
    const to = start?.data.to;
    expect(typeof to).toBe("string");
    expect(String(to)).toMatch(/^[0-9a-f-]{36}$/);
    expect(conversationArgs(mac.started())).toEqual(["--session-id", String(to)]);
    expect(mac.started()).not.toContain(id);
  });
});
