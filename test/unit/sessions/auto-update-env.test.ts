import { describe, expect, test } from "bun:test";
import { LinearId } from "../../../src/core/ids.ts";
import { claudeLaunch } from "../../../src/sessions/claude/launch.ts";
import type { SessionSpec } from "../../../src/sessions/runner.ts";

const ID = "0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10";

function spec(env: SessionSpec["env"]): SessionSpec {
  return {
    target: { role: "engineer", card: LinearId.parse("A-1") },
    cwd: "/repo/.devd/worktrees/A-1",
    rolePromptFile: "/home/u/.devd/roles/role.md",
    firstMessage: "Start.",
    env,
    tools: { mcpServers: {}, allowedTools: [] },
  };
}

describe("claude auto-update in a session", () => {
  const caller = { HOME: "/home/u", PATH: "/usr/bin", XDG_RUNTIME_DIR: "/run/user/1" };

  for (const resume of [false, true]) {
    test(`${resume ? "a resumed" : "a spawned"} session gets DISABLE_AUTOUPDATER=1`, () => {
      const plan = claudeLaunch(spec(caller), { sessionId: ID, model: "m", resume });
      expect(plan.env.DISABLE_AUTOUPDATER).toBe("1");
      expect(plan.args).toContain("DISABLE_AUTOUPDATER");
    });

    test(`${resume ? "a resumed" : "a spawned"} session keeps the caller's DISABLE_AUTOUPDATER`, () => {
      const plan = claudeLaunch(spec({ ...caller, DISABLE_AUTOUPDATER: "0" }), {
        sessionId: ID,
        model: "m",
        resume,
      });
      expect(plan.env.DISABLE_AUTOUPDATER).toBe("0");
    });
  }
});
