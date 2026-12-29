/** The Codex sandbox probe runs a program that both macOS and Linux have. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import { checkCodexEngineer } from "../../../src/sessions/codex/engineer-check.ts";
import { codexPermissionSettings } from "../../../src/sessions/codex/launch.ts";
import { tempDir } from "../../helpers/tmp.ts";

const done = (code: number, stdout = "", stderr = ""): Result<RunOutput, RunError> =>
  ok({
    pid: 1,
    exitCode: code,
    signal: null,
    timedOut: false,
    stdout,
    stderr,
    truncated: false,
    durationMs: 1,
  });

const VERBS = {
  preToolUse: "codex-pre-tool",
  sessionStart: "codex-session-start",
  userPromptSubmit: "codex-prompt-submit",
  stop: "codex-stop",
};

const trusted = (home: string) =>
  `${JSON.stringify({
    id: 2,
    result: {
      data: [
        {
          errors: [],
          hooks: Object.entries(VERBS).map(([eventName, verb]) => ({
            eventName,
            command: `devd hook ${verb}`,
            enabled: true,
            trustStatus: "trusted",
            sourcePath: join(home, "hooks.json"),
            matcher: null,
          })),
        },
      ],
    },
  })}\n`;

/** A codex whose sandbox runs `/bin/sh` but has no `/bin/true`, or refuses every command. */
function fakeCodex(home: string, sandbox: "mac" | "refuse") {
  return async (req: RunRequest): Promise<Result<RunOutput, RunError>> => {
    const args = req.args ?? [];
    if (args.includes("app-server")) return done(0, trusted(home));
    if (args[0] !== "sandbox") return done(0);
    const command = args.slice(args.indexOf("--") + 1);
    if (sandbox === "refuse") return done(1, "", "sandbox refused");
    if (command.join(" ") === "/bin/sh -c true") return done(0);
    // The macOS write probe: the sandbox refuses a write outside its folders.
    if (command[0] === "/bin/sh" && command[1] === "-c" && command[2]?.startsWith("echo x"))
      return done(1, "", "operation not permitted");
    return done(1, "", `execvp() of '${command[0]}' failed: No such file or directory`);
  };
}

async function check(sandbox: "mac" | "refuse", mac: boolean) {
  const home = tempDir();
  const cwd = tempDir();
  const outside = tempDir();
  return checkCodexEngineer({
    platform: mac ? "darwin" : "linux",
    home,
    cwd,
    env: { PATH: "/usr/bin" },
    network: false,
    exec: fakeCodex(home, sandbox),
    clock: new FakeClock(1_000),
    logger: new MemoryLogger(new FakeClock(1_000)),
    ...(mac ? { macos: { settings: codexPermissionSettings(false, cwd), outside } } : {}),
  });
}

describe("the Codex sandbox probe", () => {
  test("passes with a codex that has no /bin/true, on the Linux settings", async () => {
    expect(await check("mac", false)).toBeNull();
  });

  test("passes with a codex that has no /bin/true, on the macOS settings", async () => {
    expect(await check("mac", true)).toBeNull();
  });

  test("still refuses when the sandbox refuses every command", async () => {
    for (const mac of [false, true]) {
      const failed = await check("refuse", mac);
      expect(failed?.reason).toContain("Codex workspace sandbox is unavailable");
    }
  });
});
