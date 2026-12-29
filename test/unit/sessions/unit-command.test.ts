import { describe, expect, test } from "bun:test";
import { LinearId } from "../../../src/core/ids.ts";
import {
  claudeLaunch,
  engineerEnvLoader,
  secretLoader,
  unitCommand,
} from "../../../src/sessions/claude/launch.ts";
import type { SessionSpec } from "../../../src/sessions/runner.ts";

/**
 * What systemd hands the command for one word: `$$` becomes `$`. A `$` that is not doubled
 * is one systemd may replace with a variable, so the word must hold none.
 */
function asSystemdRuns(word: string): string {
  const pairs = word.replaceAll("$$", "\u0000");
  expect(pairs).not.toContain("$");
  return pairs.replaceAll("\u0000", "$");
}

/** A shell `${`, built so that no string here looks like a template. */
const OPEN = "$".concat("{");
const MESSAGE = `Set ${OPEN}HOME} and $HOME; cost is $5, pid $$.`;
const CWD = `/repo/${OPEN}HOME}`;
const SECRET_PATH = "/home/u/.devd/locks/secret-x";

function spec(): SessionSpec {
  return {
    target: { role: "engineer", card: LinearId.parse("A-1") },
    cwd: CWD,
    rolePromptFile: "/home/u/.devd/roles/engineer.md",
    firstMessage: MESSAGE,
    env: { HOME: "/home/u", PATH: "/usr/bin:/bin" },
    tools: { mcpServers: {}, allowedTools: [] },
    secret: "s",
  };
}

describe("the words of a systemd-run command", () => {
  test("each $ is doubled and nothing else changes", () => {
    expect(unitCommand(["a", "$HOME", `x ${OPEN}Y#z} $1 $(c) $$`, "%h"])).toEqual([
      "a",
      "$$HOME",
      `x $${OPEN}Y#z} $$1 $$(c) $$$$`,
      "%h",
    ]);
  });

  test("a session start gives systemd no $ it can replace, on start and on resume", () => {
    for (const resume of [false, true]) {
      const plan = claudeLaunch(spec(), {
        sessionId: "0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10",
        model: "m",
        resume,
        secretPath: SECRET_PATH,
      });
      const command = plan.args.slice(plan.args.indexOf("--") + 1).map(asSystemdRuns);
      // The loaders and the first message reach the command as they were written.
      expect(command).toContain(secretLoader(SECRET_PATH)[2] ?? "");
      expect(command).toContain(engineerEnvLoader()[2] ?? "");
      expect(command.at(-1)).toBe(MESSAGE);
      // The working directory in the tmux words is also as it was written.
      expect(command[command.indexOf("-c") + 1]).toBe(CWD);
      expect(engineerEnvLoader()[2]).toContain(`${OPEN}DEVD_EL#export }`);
    }
  });
});
