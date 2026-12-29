import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { LinearId } from "../../../src/core/ids.ts";
import { claudeLaunch } from "../../../src/sessions/claude/launch.ts";
import { codexLaunch } from "../../../src/sessions/codex/launch.ts";
import type { SessionSpec, SessionTarget } from "../../../src/sessions/runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

function specOf(home: string, target: SessionTarget): SessionSpec {
  return {
    target,
    cwd: home,
    rolePromptFile: join(home, "role.md"),
    firstMessage: "go",
    env: { HOME: home, PATH: "/usr/bin" },
    tools: { mcpServers: {}, allowedTools: [] },
  };
}

function launchEnv(spec: SessionSpec, resume = false) {
  return claudeLaunch(spec, { sessionId: "s1", model: "m", platform: "linux", resume }).env;
}

describe("the temp folder of a session", () => {
  // A fresh home for each test: the helper removes it after the test that made it.
  let home = "";
  beforeEach(() => {
    home = tempDir("stf-");
  });
  const card = LinearId.parse("A-1");

  test("an Engineer and a verifier get an owned folder under the devd temp folder", () => {
    const targets: SessionTarget[] = [
      { role: "engineer", card },
      { role: "engineer", card, verifier: true },
    ];
    for (const target of targets) {
      const dir = launchEnv(specOf(home, target)).TMPDIR ?? "";
      expect(dir).toStartWith(join(home, ".devd", "tmp"));
      expect(existsSync(dir)).toBe(true);
      expect(readFileSync(join(dir, ".devd-temp"), "utf8")).toContain("owner=A-1\n");
    }
  });

  test("a resume makes the folder again after it was removed", () => {
    const spec = specOf(home, { role: "engineer", card });
    const first = launchEnv(spec).TMPDIR ?? "";
    rmSync(first, { recursive: true, force: true });
    const second = launchEnv(spec, true).TMPDIR ?? "";
    expect(existsSync(second)).toBe(true);
  });

  test("a session with no card has no TMPDIR from devd", () => {
    const spec = specOf(home, { role: "tl", project: "p1" });
    expect(launchEnv(spec).TMPDIR).toBeUndefined();
  });

  test("a Codex Engineer may write the folder", () => {
    const spec = specOf(home, {
      role: "engineer",
      card,
      launch: { runner: "codex", provider: "openai" },
    });
    const plan = codexLaunch(spec, {
      sessionId: "s2",
      model: "m",
      roleInstructions: "r",
      platform: "linux",
    });
    const dir = plan.env.TMPDIR ?? "";
    expect(existsSync(dir)).toBe(true);
    expect(plan.args.some((a) => a.includes(`"${dir}"="write"`))).toBe(true);
  });
});
