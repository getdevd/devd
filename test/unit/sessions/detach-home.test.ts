import { describe, expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunRequest } from "../../../src/core/run.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import { createMacosRunner } from "../../../src/sessions/macos/runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const done = ok({
  pid: 1,
  exitCode: 0,
  signal: null,
  timedOut: false,
  stdout: "",
  stderr: "",
  truncated: false,
  durationMs: 1,
});

/** The environment that the Linux runner hands to the detached unit. */
async function linuxEnv(caller: Record<string, string>): Promise<Record<string, string>> {
  const clock = new FakeClock(1_000);
  const requests: RunRequest[] = [];
  const runner = createClaudeRunner({
    clock,
    logger: new MemoryLogger(clock),
    lockDir: tempDir(),
    model: "m",
    platform: "linux",
    env: { HOME: "/home/u", PATH: "/usr/bin", XDG_RUNTIME_DIR: "/run/user/1000", ...caller },
    sandbox: { passed: false },
    exec: async (req) => {
      requests.push(req);
      return done;
    },
  });
  expect((await runner.detach(["needs", "exec", "n"])).ok).toBe(true);
  const unit = requests.find((r) => r.cmd === "systemd-run");
  const args = unit?.args ?? [];
  const named = args.flatMap((a, i) => (args[i - 1] === "--setenv" ? [a] : []));
  const env = unit?.env ?? {};
  // The unit receives a name only when --setenv names it, and the call's own environment holds it.
  for (const name of named) expect(name in env).toBe(true);
  expect(named.includes("DEVD_HOME")).toBe("DEVD_HOME" in env);
  return Object.fromEntries(
    Object.entries(env).flatMap(([k, v]) => (v === undefined ? [] : [[k, v]])),
  );
}

/** The environment that the macOS runner hands to the detached child. */
async function macosEnv(caller: Record<string, string>): Promise<Record<string, string>> {
  const clock = new FakeClock(0);
  let seen: Record<string, string> = {};
  const runner = createMacosRunner({
    clock,
    logger: new MemoryLogger(clock),
    lockDir: tempDir(),
    model: "m",
    env: { HOME: "/Users/u", PATH: "/usr/bin:/bin", ...caller },
    exec: async () => done,
    spawn: (_cmd, options) => {
      seen = Object.fromEntries(
        Object.entries(options.env ?? {}).flatMap(([k, v]) => (v === undefined ? [] : [[k, v]])),
      );
      return { unref() {} };
    },
  });
  expect((await runner.detach(["needs", "exec", "n"])).ok).toBe(true);
  return seen;
}

describe("a detached call keeps the devd home of its caller", () => {
  const runners: [string, (c: Record<string, string>) => Promise<Record<string, string>>][] = [
    ["Linux", linuxEnv],
    ["macOS", macosEnv],
  ];
  for (const [name, envOf] of runners) {
    test(`${name}: two callers get their own DEVD_HOME`, async () => {
      expect((await envOf({ DEVD_HOME: "/srv/devd-a" })).DEVD_HOME).toBe("/srv/devd-a");
      expect((await envOf({ DEVD_HOME: "/srv/devd-b" })).DEVD_HOME).toBe("/srv/devd-b");
    });

    test(`${name}: a caller without DEVD_HOME gives a call without it`, async () => {
      expect("DEVD_HOME" in (await envOf({}))).toBe(false);
      expect("DEVD_HOME" in (await envOf({ DEVD_HOME: "" }))).toBe(false);
    });
  }
});
