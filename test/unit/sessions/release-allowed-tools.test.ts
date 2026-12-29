import { describe, expect, test } from "bun:test";
import { LinearId } from "../../../src/core/ids.ts";
import { claudeLaunch, disallowedTools } from "../../../src/sessions/claude/launch.ts";

const TOOL = "Bash(scripts/release.sh:*)";

async function allowedFor(title: string | undefined): Promise<readonly string[]> {
  const mod = await import("../../../src/sessions/spawn.ts");
  const fn: ((t: string | undefined) => readonly string[]) | undefined = mod.engineerAllowedTools;
  expect(fn).toBeDefined();
  return fn?.(title) ?? ["missing"];
}

async function argsFor(title: string): Promise<readonly string[]> {
  const allowedTools = await allowedFor(title);
  const plan = claudeLaunch(
    {
      target: { role: "engineer", card: LinearId.parse("A-1") },
      cwd: "/repo/.devd/worktrees/A-1",
      rolePromptFile: "/home/u/.devd/roles/engineer.md",
      firstMessage: "Start card A-1.",
      env: { HOME: "/home/u", PATH: "/usr/bin" },
      tools: { mcpServers: {}, allowedTools },
    },
    { sessionId: "0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10", model: "claude-opus-5-5" },
  );
  return plan.args;
}

describe("the release Engineer's allowed tool", () => {
  test("a Release <version> card gets exactly the release script rule", async () => {
    expect(await allowedFor("Release 0.8.24")).toEqual([TOOL]);
    const args = await argsFor("Release 0.8.24");
    const i = args.indexOf("--allowedTools");
    expect(i).toBeGreaterThanOrEqual(0);
    expect(args[i + 1]).toBe(TOOL);
  });

  test("other titles get none", async () => {
    for (const t of [
      "Release notes cleanup",
      "Fix the tick",
      "Release 0.8.24 now",
      "Release 0.8",
      "release 0.8.24",
      "Release",
      "Release  0.8.24",
      " Release 0.8.24",
      "Release 0.8.24 ",
      "Release 0.8.24\n",
      "Release v0.8.24",
      "Release 0.8.24.1",
      "",
    ]) {
      expect(await allowedFor(t)).toEqual([]);
      expect(await argsFor(t)).not.toContain("--allowedTools");
    }
    expect(await allowedFor(undefined)).toEqual([]);
  });

  test("the deny list keeps its entries", () => {
    const denied = disallowedTools();
    expect(denied).toEqual([
      "Bash(git push:*)",
      "Bash(gh pr create:*)",
      "Bash(gh pr merge:*)",
      "Bash(git config core.hooksPath:*)",
    ]);
  });
});
