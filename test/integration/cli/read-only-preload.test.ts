/** The test preload removes DEVD_READ_ONLY, so a `bun test` run under the read-only check is not refused. */
import { expect, test } from "bun:test";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

const RUN_MS = 30_000;

test(
  "a child bun test with DEVD_READ_ONLY=1 sends a tell through main",
  async () => {
    const res = await exec({
      cmd: process.execPath,
      args: ["test", "./test/fixtures/read-only-preload/tell.fixture.ts"],
      purpose: "test: the read-only variable is removed by the test preload",
      timeoutMs: RUN_MS,
      cwd: REPO_ROOT,
      env: childEnv(tempDir(), { DEVD_READ_ONLY: "1" }),
    });
    expect(res.exitCode, res.stderr).toBe(0);
  },
  RUN_MS + 5_000,
);
