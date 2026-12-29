import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BROWSER_PROBE } from "../../../src/sessions/claude/sandbox.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const PROBE_MS = 5_000;

test("the browser probe accepts an executable cache file and refuses a plain one", async () => {
  const home = tempDir();
  const dir = join(home, ".cache/ms-playwright/chromium_headless_shell-1/x");
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, "chrome-headless-shell");
  writeFileSync(bin, "");
  chmodSync(bin, 0o644);
  const probe = async () =>
    (
      await exec({
        cmd: "/bin/sh",
        args: ["-c", BROWSER_PROBE],
        purpose: "test: run the browser probe",
        timeoutMs: PROBE_MS,
        env: childEnv(home, { PATH: "/nonexistent" }),
      })
    ).exitCode;
  expect(await probe()).toBe(1);
  chmodSync(bin, 0o755);
  expect(await probe()).toBe(0);
});
