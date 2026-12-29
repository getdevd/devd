import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { tempDir } from "../../helpers/tmp.ts";

type Call = { cmd: string[]; options: Record<string, unknown>; unrefs: number };

async function setup(env: Record<string, string>, spawnThrows = false) {
  const mod = await import("../../../src/sessions/macos/runner.ts").catch(() => null);
  expect(mod?.createMacosRunner).toBeDefined();
  if (mod === null) throw new Error("macos runner is missing");
  const clock = new FakeClock(0);
  const calls: Call[] = [];
  const lockDir = tempDir();
  const runner = mod.createMacosRunner({
    clock,
    logger: new MemoryLogger(clock),
    lockDir,
    model: "m",
    env,
    // A runner without the macOS detach would call this instead; nothing real starts.
    exec: async () =>
      ok({
        pid: 1,
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: "",
        stderr: "",
        truncated: false,
        durationMs: 1,
      }),
    spawn: (cmd, options) => {
      if (spawnThrows) throw new Error("spawn failed");
      const call: Call = { cmd, options, unrefs: 0 };
      calls.push(call);
      return {
        unref() {
          call.unrefs++;
        },
      };
    },
  });
  return { runner, calls, lockDir };
}

const CALLER = { HOME: "/Users/u", PATH: "/usr/bin:/bin" };

describe("detach on macOS", () => {
  test("detach spawns env -u <credentials> devd <argv> detached, with stdio ignored, and unrefs", async () => {
    const { runner, calls } = await setup(CALLER);
    const res = await runner.detach(["done", "--card", "A-1"]);
    expect(res.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.cmd).toEqual([
      "env",
      ...[
        "ANTHROPIC_BASE_URL",
        "ANTHROPIC_AUTH_TOKEN",
        "ANTHROPIC_API_KEY",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "DEVD_VERIFIER_STAGING_SECRET_FILE",
        "DEVD_VERIFIER_STAGING_PROOF_TOOLS",
      ].flatMap((n) => ["-u", n]),
      "devd",
      "done",
      "--card",
      "A-1",
    ]);
    expect(calls[0]?.options.detached).toBe(true);
    expect(calls[0]?.options.stdio).toEqual(["ignore", "ignore", "ignore"]);
    expect(calls[0]?.options.cwd).toBe("/Users/u");
    expect(calls[0]?.unrefs).toBe(1);
  });

  test("detach with a session secret puts it in a 0600 file, not in the argv or the env", async () => {
    const { runner, calls, lockDir } = await setup({ ...CALLER, DEVD_SESSION_SECRET: "s3cret" });
    expect((await runner.detach(["x"])).ok).toBe(true);
    const cmd = calls[0]?.cmd ?? [];
    expect(cmd.slice(0, 2)).toEqual(["sh", "-c"]);
    expect(cmd.join(" ")).not.toContain("s3cret");
    expect(existsSync(cmd[4] ?? "")).toBe(true);
    const files = readdirSync(lockDir);
    expect(files).toHaveLength(1);
    expect(statSync(join(lockDir, files[0] ?? "")).mode & 0o777).toBe(0o600);
    expect(readFileSync(cmd[4] ?? "", "utf8")).toBe("s3cret");
    expect(JSON.stringify(calls[0]?.options)).not.toContain("s3cret");
  });

  test("detach reports a spawn that throws and leaves no secret file", async () => {
    const { runner, lockDir } = await setup({ ...CALLER, DEVD_SESSION_SECRET: "s3cret" }, true);
    const res = await runner.detach(["x"]);
    expect(res.ok).toBe(false);
    expect(readdirSync(lockDir)).toHaveLength(0);
  });

  test("env passes only the allowlisted names", async () => {
    const { runner, calls } = await setup({
      ...CALLER,
      ANTHROPIC_API_KEY: "sk-secret",
      DEVD_SESSION_SECRET: "s3cret",
      DEVD_SESSION_ID: "sid",
      RANDOM_OTHER: "1",
    });
    await runner.detach(["x"]);
    expect(calls).toHaveLength(1);
    const env = z.record(z.string(), z.string()).parse(calls[0]?.options.env);
    expect(env.HOME).toBe("/Users/u");
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.DEVD_SESSION_SECRET).toBeUndefined();
    expect(env.DEVD_SESSION_ID).toBeUndefined();
    expect(env.RANDOM_OTHER).toBeUndefined();
    expect(env.DEVD_HANDOFF_SESSION_ID).toBe("sid");
  });
});
