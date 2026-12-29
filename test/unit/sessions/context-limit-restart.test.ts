import { describe, expect, test } from "bun:test";
import { ID, rig } from "../../helpers/context-restart-rig.ts";

describe("a resume after a context-limit stop", () => {
  test("starts a new conversation in the same worktree", async () => {
    const r = rig({ reason: "context limit" });
    const res = await r.resume();
    expect(res.ok).toBe(true);
    const { args, sent, message, count } = r.launched();
    expect(count).toBe(1);
    expect(args[0]).toBe("--session-id");
    const fresh = args[1] ?? "";
    expect(fresh).toMatch(/^[0-9a-f-]{36}$/);
    expect(fresh).not.toBe(ID);
    expect(args).not.toContain("--resume");
    expect(sent.join(" ")).toContain(r.cwd);
    expect(message).toContain("Your earlier conversation did not move");
    expect(message).toContain("findings: F7");
    expect(message).toContain("Full verification: unknown");
    expect(message).toContain("carry on with the real run");
    expect(r.store.getSession(ID)?.conversation_id).toBe(fresh);
    expect(r.store.getSession(ID)?.session_id).toBe(ID);
  });

  test("a later resume continues the new conversation", async () => {
    const r = rig({ reason: "context limit" });
    expect((await r.resume()).ok).toBe(true);
    const fresh = r.store.getSession(ID)?.conversation_id;
    r.store.recordSessionExit(ID, "stop");
    expect((await r.resume()).ok).toBe(true);
    const second = r.launched(1);
    expect(second.count).toBe(2);
    expect(second.args.slice(0, 2)).toEqual(["--resume", fresh ?? ""]);
  });
});

describe("a resume after any other stop continues the conversation", () => {
  test.each([
    ["another stop reason", { reason: "idle 30 minutes" }],
    ["no stop reason", {}],
    ["a context-limit stop of an earlier attempt", { reason: "context limit", resumedAfter: true }],
  ])("%s", async (_name, opts) => {
    const r = rig(opts);
    expect((await r.resume()).ok).toBe(true);
    const { args, message } = r.launched();
    expect(args.slice(0, 2)).toEqual(["--resume", ID]);
    expect(args).not.toContain("--session-id");
    expect(message).not.toContain("Your earlier conversation did not move");
    expect(r.store.getSession(ID)?.conversation_id).toBeUndefined();
  });
});
