/**
 * requireClaudeLogin against the real `claude`, with no login anywhere. Not part of
 * `bun test`; it runs only on purpose:
 *
 *   DEVD_LIVE=1 bun test --timeout 150000 ./test/live/claude-login.live.ts
 *
 * It never skips: a missing `claude` binary, a timeout or any other cause fails it.
 */
import { beforeAll, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { basename, dirname } from "node:path";
import { exec } from "../helpers/cli.ts";
import { tempDir } from "../helpers/tmp.ts";
import { requireClaudeLogin } from "./fixtures/claude-login.ts";

beforeAll(() => {
  if (process.env.DEVD_LIVE !== "1") throw new Error("a live test: set DEVD_LIVE=1 to run it");
});

/**
 * The directory of the real `claude`. A version manager's shim (mise) needs the user's
 * own HOME to find the tool, which the isolated environment does not have, so the shim
 * is resolved here, with the parent environment, to the tool it stands for.
 */
async function claudeDir(): Promise<string> {
  const found = Bun.which("claude");
  if (found === null) throw new Error("claude is not installed (not found on PATH)");
  if (basename(realpathSync(found)) !== "mise") return dirname(found);
  const res = await exec({
    cmd: realpathSync(found),
    args: ["which", "claude"],
    purpose: "test: find the real claude behind the mise shim",
    timeoutMs: 30_000,
  });
  if (res.exitCode !== 0) throw new Error(`mise could not find claude: ${res.stderr}`);
  return dirname(res.stdout.trim());
}

test("requireClaudeLogin fails with the login message when no login exists", async () => {
  const configDir = tempDir("devd-live-claude-config-");
  // Built from scratch (D1): nothing from the parent process can supply a login.
  const env = {
    PATH: `${await claudeDir()}:${dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: tempDir("devd-live-claude-home-"),
    CLAUDE_CONFIG_DIR: configDir,
  };
  const failure = await requireClaudeLogin(env).then(
    () => null,
    (e: unknown) => (e instanceof Error ? e.message : String(e)),
  );
  expect(failure).not.toBeNull();
  expect(failure).not.toContain("claude preflight failed");
  expect(failure?.startsWith("no usable Claude login")).toBe(true);
  expect(failure).toContain(configDir);
}, 150_000); // the mise lookup (30 s) and the preflight (60 s), with headroom
