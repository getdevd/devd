import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import { restartChiefOfStaff, resumeSession } from "../../../src/sessions/lifecycle.ts";
import type { SessionError, SessionRef, SessionSpec } from "../../../src/sessions/runner.ts";
import { cosRig } from "../../helpers/cos-rig.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** A runner for the rig that finds the stored conversation gone, as the real runner does. */
function rigWith(storedGone: boolean) {
  const r = cosRig();
  const specs: SessionSpec[] = [];
  Object.assign(r.runner, {
    resume: async (_ref: SessionRef, spec?: SessionSpec) => {
      if (spec !== undefined) specs.push(spec);
      if (storedGone && spec?.newConversationId === undefined) {
        const gone: SessionError = {
          kind: "resume-failed",
          detail: "the conversation file is gone",
          conversationGone: true,
        };
        return err(gone);
      }
      return ok(undefined);
    },
  });
  r.addEm("gone");
  r.store.addDevdMessage({
    kind: "session-tell",
    type: "message",
    from: "owner",
    to: "em",
    text: "wait",
  });
  const row = r.store.newestSessionNamed("em");
  if (row === null) throw new Error("no row");
  return { ...r, specs, row };
}

describe("a chief of staff whose conversation is gone", () => {
  test("a resume starts once with a new conversation id and keeps its messages unread", async () => {
    const r = rigWith(true);
    const res = await resumeSession({ session: "em", message: "go on", env: {} }, r.life);
    expect(res.ok).toBe(true);
    expect(r.specs.length).toBe(2);
    expect(r.specs[1]?.newConversationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(r.specs[1]?.conversationGone).toBe(true);
    const after = r.store.getSession("s-em");
    expect(after?.session_id).toBe("s-em");
    expect(after?.conversation_id).toBe(r.specs[1]?.newConversationId ?? "");
    expect(r.store.pendingMessages(["em"]).length).toBe(1);
  });

  test("the automatic restart does the same", async () => {
    const r = rigWith(true);
    const res = await restartChiefOfStaff(r.row, "go", r.life, {});
    expect(res.resumed).toBe(true);
    expect(r.specs.length).toBe(2);
    expect(r.specs[1]?.newConversationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(r.store.getSession("s-em")?.conversation_id).toBe(r.specs[1]?.newConversationId ?? "");
    expect(r.store.pendingMessages(["em"]).length).toBe(1);
  });

  test("with a stored conversation both continue it", async () => {
    const r = rigWith(false);
    expect((await resumeSession({ session: "em", message: "go", env: {} }, r.life)).ok).toBe(true);
    expect(r.specs.length).toBe(1);
    expect(r.specs[0]?.newConversationId).toBeUndefined();
    r.store.recordSessionExit("s-em", "stop");
    const again = await restartChiefOfStaff(r.row, "go", r.life, {});
    expect(again.resumed).toBe(true);
    expect(r.specs.at(-1)?.newConversationId).toBeUndefined();
  });
});

const out = (stdout = ""): Result<RunOutput, RunError> =>
  ok({
    pid: 1,
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout,
    stderr: "",
    truncated: false,
    durationMs: 1,
  });

describe("the macOS runner", () => {
  test("refuses a resume with no conversation before any launch", async () => {
    const { createMacosRunner } = await import("../../../src/sessions/macos/runner.ts");
    const home = tempDir();
    mkdirSync(join(home, ".claude", "projects"), { recursive: true });
    const clock = new FakeClock(0);
    const calls: RunRequest[] = [];
    const runner = createMacosRunner({
      clock,
      logger: new MemoryLogger(clock),
      lockDir: join(home, "locks"),
      model: "claude-opus-5-5",
      env: { HOME: home },
      exec: async (req) => {
        calls.push(req);
        return out();
      },
    });
    const ref: SessionRef = {
      sessionId: "0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10",
      name: "em",
      runtime: "claude",
      handle: "h",
    };
    const res = await runner.resume(ref, {
      target: { role: "em" },
      cwd: home,
      rolePromptFile: join(home, "role.md"),
      firstMessage: "go",
      sessionId: ref.sessionId,
      secret: "s",
      env: { HOME: home, PATH: "/usr/bin:/bin" },
      tools: { mcpServers: {}, allowedTools: [] },
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.kind).toBe("resume-failed");
    if (res.error.kind === "resume-failed") expect(res.error.conversationGone).toBe(true);
    expect(calls).toEqual([]);
  });
});
