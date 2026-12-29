import { describe, expect, test } from "bun:test";
import { LinearId } from "../../../src/core/ids.ts";
import { codexLaunch } from "../../../src/sessions/codex/launch.ts";
import type { LaunchPlan } from "../../../src/sessions/linux-launch.ts";
import type { SessionSpec } from "../../../src/sessions/runner.ts";

const ID = "0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10";

function spec(firstMessage: string): SessionSpec {
  return {
    target: { role: "engineer", card: LinearId.parse("A-1"), model: "m" },
    cwd: "/repo",
    rolePromptFile: "/home/u/.devd/roles/engineer.md",
    firstMessage,
    env: { HOME: "/home/u", PATH: "/usr/bin:/bin" },
    tools: { mcpServers: {}, allowedTools: [] },
  };
}

/** A role of about 36000 bytes with the characters a shell or TOML string treats specially. */
const ROLE = `# Role: Engineer\n$HOME "quoted" 'single' \`tick\` \\ back é 日本\n\n${"line of text $x {y}\n".repeat(1800)}\n\n`;

function plan(role: string, message: string, resume: boolean, home = "/home/u"): LaunchPlan {
  return codexLaunch(spec(message), {
    sessionId: ID,
    model: "m",
    roleInstructions: role,
    codexHome: "/home/u/codex",
    secretPath: `${home}/secret`,
    messagePath: `${home}/message`,
    instructionsPath: `${home}/instructions`,
    platform: "linux",
    ...(resume ? { nativeSessionId: "native-1" } : {}),
  });
}

describe("the Codex role instructions go by file", () => {
  test("no word of the terminal command holds the role", () => {
    for (const resume of [false, true]) {
      const p = plan(ROLE, "go", resume);
      expect(Buffer.byteLength(ROLE)).toBeGreaterThan(35_000);
      for (const word of p.args) expect(Buffer.byteLength(word)).toBeLessThan(4000);
      expect(p.args.join(" ")).not.toContain("Role: Engineer");
      expect(p.instructionsFile).toEqual({
        path: "/home/u/instructions",
        content: `developer_instructions=${JSON.stringify(ROLE)}`,
      });
    }
  });

  test("a role over the argument limit is refused", () => {
    expect(() => plan("a".repeat(120_001), "go", false)).toThrow("120000");
  });
});
