import { expect, test } from "bun:test";
import { LinearId } from "../../../src/core/ids.ts";
import { type SessionSpec, type SessionTarget, sessionEnv } from "../../../src/sessions/runner.ts";

const ENGINEER: SessionTarget = { role: "engineer", card: LinearId.parse("A-1") };
const VERIFIER: SessionTarget = { ...ENGINEER, verifier: true };

function spec(target: SessionTarget, verifierEnv?: Record<string, string>): SessionSpec {
  return {
    target,
    cwd: "/repo/.devd/worktrees/A-1",
    rolePromptFile: "/home/u/.devd/roles/engineer.md",
    firstMessage: "Start card A-1.",
    env: { HOME: "/home/u", PATH: "/usr/bin:/bin" },
    tools: { mcpServers: {}, allowedTools: [] },
    ...(verifierEnv === undefined ? {} : { verifierEnv }),
  };
}

const map = { DEVD_STAGING_LOG_PROJECT: "test-project", OTHER: "v" };

test("a verifier gets each variable of the map", () => {
  const env = sessionEnv(spec(VERIFIER, map), "s1");
  expect(env.DEVD_STAGING_LOG_PROJECT).toBe("test-project");
  expect(env.OTHER).toBe("v");
});

test("an Engineer for the same project gets none, and no map sets none", () => {
  const eng = sessionEnv(spec(ENGINEER, map), "s1");
  expect(eng.DEVD_STAGING_LOG_PROJECT).toBeUndefined();
  expect(eng.OTHER).toBeUndefined();
  expect(sessionEnv(spec(VERIFIER), "s1").DEVD_STAGING_LOG_PROJECT).toBeUndefined();
});
