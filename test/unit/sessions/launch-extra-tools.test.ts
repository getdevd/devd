import { describe, expect, test } from "bun:test";
import { LinearId } from "../../../src/core/ids.ts";
import { claudeArgs } from "../../../src/sessions/claude/launch.ts";
import type { SessionSpec, SessionTarget } from "../../../src/sessions/runner.ts";

const RULES = [
  "Bash(git push:*)",
  "Bash(gh pr create:*)",
  "Bash(gh pr merge:*)",
  "Bash(git config core.hooksPath:*)",
];

function spec(target: SessionTarget): SessionSpec {
  return {
    target,
    cwd: "/repo/.devd/worktrees/A-1",
    rolePromptFile: "/home/u/.devd/roles/engineer.md",
    firstMessage: "Start card A-1.",
    env: {},
    tools: { mcpServers: {}, allowedTools: [] },
  };
}

/** The values of the list flag `name`, up to the next flag. */
function listOf(args: readonly string[], name: string): string[] {
  const at = args.indexOf(name);
  expect(at).toBeGreaterThan(-1);
  const rest = args.slice(at + 1);
  const end = rest.findIndex((a) => a.startsWith("--"));
  return end === -1 ? rest : rest.slice(0, end);
}

const card = LinearId.parse("A-1");

describe("claudeArgs with extra tools", () => {
  test("an added tool is loaded and not denied; the deny rules stay", () => {
    const args = claudeArgs(
      spec({ role: "engineer", card, extraTools: ["Artifact"] }),
      "id",
      "m",
      false,
      undefined,
      undefined,
    );
    expect(listOf(args, "--tools")).toContain("Artifact");
    const denied = listOf(args, "--disallowedTools");
    expect(denied).not.toContain("Artifact");
    for (const rule of RULES) expect(denied).toContain(rule);
    expect(denied).toContain("Agent");
  });

  test("without extra tools both lists are as before", () => {
    for (const resume of [false, true]) {
      const args = claudeArgs(
        spec({ role: "engineer", card }),
        "id",
        "m",
        resume,
        undefined,
        undefined,
      );
      expect(listOf(args, "--tools")).toEqual(["Bash", "Read", "Edit", "Write"]);
      expect(listOf(args, "--disallowedTools")).toEqual([
        ...RULES,
        "Artifact",
        "SendFeedback",
        "Workflow",
        "AskUserQuestion",
        "ScheduleWakeup",
        "ReportFindings",
        "ReadNotifications",
        "ListAgents",
        "Skill",
        "Agent",
      ]);
    }
  });

  test("a configured deny list loses only the added name", () => {
    const args = claudeArgs(
      spec({ role: "engineer", card, extraTools: ["Artifact"] }),
      "id",
      "m",
      true,
      { deniedTools: ["Artifact", "Skill"] },
      undefined,
    );
    expect(listOf(args, "--disallowedTools")).toEqual([...RULES, "Skill"]);
    expect(listOf(args, "--tools")).toEqual(["Bash", "Read", "Edit", "Write", "Artifact"]);
  });
});
