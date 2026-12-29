import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { LinearId } from "../../../src/core/ids.ts";
import { claudeLaunch } from "../../../src/sessions/claude/launch.ts";
import { macosLaunch } from "../../../src/sessions/macos/launch.ts";
import type { SessionSpec, SessionTarget } from "../../../src/sessions/runner.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10";
const ROLES: Record<string, SessionTarget> = {
  engineer: { role: "engineer", card: LinearId.parse("A-1") },
  verifier: { role: "engineer", card: LinearId.parse("A-1"), verifier: true },
  tl: { role: "tl", project: "p1" },
};

const specOf = (target: SessionTarget): SessionSpec => ({
  target,
  cwd: "/",
  rolePromptFile: "/role.md",
  firstMessage: "Start.",
  env: { HOME: "/home/u", PATH: "/usr/bin:/bin" },
  tools: { mcpServers: {}, allowedTools: [] },
});

/** The words after the `--` that follows `new-session`: the command the terminal server runs. */
function sessionWords(args: readonly string[], unit: boolean): string[] {
  const after = args.slice(args.indexOf("new-session"));
  const words = after.slice(after.indexOf("--") + 1);
  // `systemd-run` turns `$$` back into `$` before the shell sees the words.
  return unit ? words.map((w) => w.replaceAll("$$", "$")) : words;
}

/** Puts `env` in place of the session program `claude`, and drops the program's own arguments. */
function withEnvProgram(words: readonly string[], dir: string): string[] {
  const register = words.indexOf("devd-register");
  if (register >= 0)
    return [
      ...words.slice(0, register - 1),
      words[register - 1]?.replace('claude "$@"', "env") ?? "",
      "devd-register",
      join(dir, "members"),
    ];
  return [...words.slice(0, words.indexOf("claude")), "env"];
}

/** The environment the words leave to their last program, when the caller has the terminal variables. */
async function envOf(words: readonly string[], dir: string): Promise<string> {
  const [cmd = "", ...args] = words;
  const out = await exec({
    cmd,
    args,
    purpose: "test: the environment a session program gets",
    // hygiene-allow real-deadline: a kill limit for a child that ends at once
    timeoutMs: 20_000,
    env: childEnv(dir, { TMUX: "/x,1,0", TMUX_PANE: "%1" }),
  });
  expect(out.stderr).toBe("");
  expect(out.exitCode).toBe(0);
  return out.stdout;
}

describe("the environment of a session", () => {
  for (const [role, target] of Object.entries(ROLES)) {
    test(`${role}: the macOS launch with no members file has no TMUX variable`, async () => {
      const dir = tempDir();
      const plan = macosLaunch(specOf(target), { sessionId: ID, model: "m" });
      const text = await envOf(withEnvProgram(sessionWords(plan.args, false), dir), dir);
      expect(text).toContain("PATH=");
      expect(text.split("\n").filter((l) => l.startsWith("TMUX"))).toEqual([]);
    });

    test(`${role}: the macOS launch with a members file has no TMUX variable`, async () => {
      const dir = tempDir();
      const plan = macosLaunch(specOf(target), {
        sessionId: ID,
        model: "m",
        membersPath: join(dir, "members"),
      });
      const text = await envOf(withEnvProgram(sessionWords(plan.args, false), dir), dir);
      expect(text).toContain("PATH=");
      expect(text.split("\n").filter((l) => l.startsWith("TMUX"))).toEqual([]);
    });

    test(`${role}: the Linux launch has no TMUX variable`, async () => {
      const dir = tempDir();
      const plan = claudeLaunch(specOf(target), { sessionId: ID, model: "m", platform: "linux" });
      const text = await envOf(withEnvProgram(sessionWords(plan.args, true), dir), dir);
      expect(text).toContain("PATH=");
      expect(text.split("\n").filter((l) => l.startsWith("TMUX"))).toEqual([]);
    });
  }
});
