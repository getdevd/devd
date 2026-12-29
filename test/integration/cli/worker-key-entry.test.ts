import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Two runs of the real entry point, 20 s each at most, plus 5 s of setup: the 45 s file budget.
const RUN_MS = 20_000;

/** The entry point from source, with the marker of a forced command and a made-up session. */
function entry(home: string, args: string[]) {
  return exec({
    cmd: process.execPath,
    args: ["src/cli/main.ts", ...args],
    purpose: "test: the entry point refuses an offline tool bridge over a worker key",
    timeoutMs: RUN_MS,
    cwd: REPO_ROOT,
    env: childEnv(home, {
      SSH_ORIGINAL_COMMAND: "printf x; 'sh' 'env'",
      DEVD_SESSION_ID: "made-up-session",
      DEVD_SESSION_SECRET: "made-up-secret",
    }),
    stdin: '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n',
  });
}

test("devd eval engineer-tools over a worker key is refused before it runs", async () => {
  const dir = tempDir("worker-key-entry-");
  const log = join(dir, "log.jsonl");
  const res = await entry(dir, ["eval", "engineer-tools", "a".repeat(64), log]);
  expect(res.exitCode).toBe(126);
  expect(res.stderr).toContain("devd: refused:");
  expect(res.stdout).toBe("");
  expect(existsSync(log)).toBe(false);
});

test("devd eval tl-tools over a worker key is refused before it runs", async () => {
  const dir = tempDir("worker-key-entry-");
  const log = join(dir, "log.jsonl");
  const file = join(dir, "case.json");
  writeFileSync(file, "{}");
  const res = await entry(dir, ["eval", "tl-tools", file, log]);
  expect(res.exitCode).toBe(126);
  expect(res.stderr).toContain("devd: refused:");
  expect(res.stdout).toBe("");
  expect(existsSync(log)).toBe(false);
});
