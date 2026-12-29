import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LinearId } from "../../../src/core/ids.ts";
import { codexLaunch } from "../../../src/sessions/codex/launch.ts";
import type { LaunchPlan } from "../../../src/sessions/linux-launch.ts";
import { execBounded } from "../../helpers/gate-exec.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** A role of about 36000 bytes with the characters a shell or TOML string treats specially. */
const ROLE = `# Role: Engineer\n$HOME "quoted" 'single' \`tick\` \\ back é 日本\n\n${"line of text $x {y}\n".repeat(1800)}\n\n`;

function plan(message: string, resume: boolean, home: string): LaunchPlan {
  return codexLaunch(
    {
      target: { role: "engineer", card: LinearId.parse("A-1"), model: "m" },
      cwd: "/repo",
      rolePromptFile: "/roles/engineer.md",
      firstMessage: message,
      env: { HOME: home, PATH: "/usr/bin:/bin" },
      tools: { mcpServers: {}, allowedTools: [] },
    },
    {
      sessionId: "0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10",
      model: "m",
      roleInstructions: ROLE,
      codexHome: `${home}/codex`,
      messagePath: `${home}/message`,
      instructionsPath: `${home}/instructions`,
      platform: "linux",
      ...(resume ? { nativeSessionId: "native-1" } : {}),
    },
  );
}

describe("the launch command run for real", () => {
  /** Runs the terminal command of `p` with a stand-in `codex` that is given as `codexBody`. */
  function run(p: LaunchPlan, dir: string, codexBody: string) {
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "codex"), `#!/bin/sh\n${codexBody}\n`, { mode: 0o755 });
    // The words after the terminal command's `--`, with systemd's `$$` undone.
    const words = p.args.map((w) => w.replaceAll("$$", "$"));
    const [cmd = "", ...args] = words.slice(words.indexOf("--", words.indexOf("new-session")) + 1);
    return execBounded({
      cmd,
      args,
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir },
      cwd: dir,
      purpose: "test: launch command",
    });
  }

  test.each([
    { message: "first\n\n", resume: false },
    { message: "", resume: true },
  ])(
    "codex receives the exact role, message and resume id: $resume",
    async ({ message, resume }) => {
      const dir = tempDir();
      const p = plan(message, resume, dir);
      for (const f of [p.messageFile, p.instructionsFile])
        if (f !== undefined) writeFileSync(f.path, f.content, { mode: 0o600 });
      // The stand-in writes each argument, NUL-terminated, to a file.
      const res = await run(p, dir, `for a; do printf '%s\\0' "$a"; done > "${dir}/argv"`);
      expect(res.exitCode).toBe(0);
      const argv = readFileSync(join(dir, "argv"), "utf8").split("\0").slice(0, -1);
      expect(argv).toContain(`developer_instructions=${JSON.stringify(ROLE)}`);
      expect(argv.at(-1)).toBe(message);
      expect(argv.includes("resume")).toBe(resume);
      for (const f of [p.messageFile, p.instructionsFile])
        if (f !== undefined) expect(existsSync(f.path)).toBe(false);
    },
  );

  test("a role file that cannot be read stops the launch and removes the other files", async () => {
    const dir = tempDir();
    const p = plan("go", false, dir);
    writeFileSync(join(dir, "message"), "go");
    const res = await run(p, dir, `touch "${dir}/ran"`);
    expect(res.exitCode).not.toBe(0);
    expect(existsSync(join(dir, "ran"))).toBe(false);
    expect(existsSync(join(dir, "message"))).toBe(false);
  });
});
