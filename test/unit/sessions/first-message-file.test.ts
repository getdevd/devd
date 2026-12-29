import { describe, expect, test } from "bun:test";
import { LinearId } from "../../../src/core/ids.ts";
import { claudeLaunch } from "../../../src/sessions/claude/launch.ts";
import type { SessionSpec } from "../../../src/sessions/runner.ts";

const ID = "0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10";
const PATH_ = "/home/u/.devd/locks/message-x";

function spec(firstMessage: string): SessionSpec {
  return {
    target: { role: "engineer", card: LinearId.parse("A-1") },
    cwd: "/repo",
    rolePromptFile: "/home/u/.devd/roles/engineer.md",
    firstMessage,
    env: { HOME: "/home/u", PATH: "/usr/bin:/bin" },
    tools: { mcpServers: {}, allowedTools: [] },
  };
}

const launch = (message: string, resume: boolean, messagePath: string | undefined = PATH_) =>
  claudeLaunch(spec(message), { sessionId: ID, model: "m", resume, messagePath });

describe("the first message goes by file", () => {
  test("a 100000 character message is not in the args, which stay short", () => {
    const message = `${"x".repeat(100_000 - 1)}y`;
    const plan = launch(message, false);
    const all = plan.args.join(" ");
    expect(all).not.toContain("xxxxxxxxxxxxxxxxxxxx");
    expect(all).toContain(PATH_);
    expect(all.length).toBeLessThan(4000);
    expect(plan.messageFile).toEqual({ path: PATH_, content: message });
  });

  test("a message over 120000 bytes is refused with the limit named; 120000 bytes pass", () => {
    expect(() => launch("a".repeat(120_001), false)).toThrow("120000");
    expect(() => launch("é".repeat(60_001), false)).toThrow("120000");
    expect(() => launch("a".repeat(120_000), false)).not.toThrow();
    expect(() => launch("é".repeat(60_000), false)).not.toThrow();
  });

  test("a fresh launch and a resume both read the file; a resume keeps its session id", () => {
    for (const resume of [false, true]) {
      const args = launch("hello", resume).args;
      expect(args).toContain(PATH_);
      expect(args).not.toContain("hello");
      expect(args).toContain(resume ? "--resume" : "--session-id");
      expect(args).toContain(ID);
    }
  });
});
