import { describe, expect, test } from "bun:test";
import { LinearId } from "../../../src/core/ids.ts";
import { claudeLaunch } from "../../../src/sessions/claude/launch.ts";
import type { SessionSpec, SessionTarget } from "../../../src/sessions/runner.ts";

const ID = "0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10";

/** The claude argv of a fresh start of `target`. */
function argsOf(target: SessionTarget): string[] {
  const spec: SessionSpec = {
    target,
    cwd: "/repo/.devd/worktrees/A-1",
    rolePromptFile: "/home/u/.devd/roles/role.md",
    firstMessage: "Start.",
    env: { HOME: "/home/u", PATH: "/usr/bin" },
    tools: { mcpServers: {}, allowedTools: [] },
  };
  const { args } = claudeLaunch(spec, { sessionId: ID, model: "m", resume: false });
  return args.slice(args.indexOf("claude") + 1);
}

/** The values after `flag`, up to the next flag. */
function valuesOf(args: readonly string[], flag: string): string[] {
  const at = args.indexOf(flag);
  expect(at).toBeGreaterThan(-1);
  const rest = args.slice(at + 1);
  const end = rest.findIndex((a) => a.startsWith("--"));
  return end === -1 ? rest : rest.slice(0, end);
}

describe("the choice pop-up tool", () => {
  test("the EM loads it and does not deny it", () => {
    const args = argsOf({ role: "em" });
    expect(valuesOf(args, "--tools")).toContain("AskUserQuestion");
    expect(valuesOf(args, "--disallowedTools")).not.toContain("AskUserQuestion");
  });

  test("the TL, the operator and an Engineer deny it and do not load it", () => {
    const targets: SessionTarget[] = [
      { role: "tl", project: "p1" },
      { role: "operator" },
      { role: "engineer", card: LinearId.parse("A-1") },
    ];
    for (const target of targets) {
      const args = argsOf(target);
      expect(valuesOf(args, "--disallowedTools")).toContain("AskUserQuestion");
      expect(valuesOf(args, "--tools")).not.toContain("AskUserQuestion");
    }
  });
});
