import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv, tool } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SCRIPT = join(REPO_ROOT, "checks", "old-verify-code-removed");

describe("checks/old-verify-code-removed", () => {
  test("the old waiver, proof, rerun and stale-alert code is gone and the verify code is smaller", async () => {
    expect(existsSync(SCRIPT)).toBe(true);
    const res = await exec({
      cmd: tool("bash"),
      args: [SCRIPT],
      purpose: "run the removed-code check of the verifier card",
      // hygiene-allow real-deadline: a real bash child; the kill limit of one local grep run.
      timeoutMs: 30_000,
      cwd: REPO_ROOT,
      env: childEnv(tempDir()),
    });
    expect(res.stdout).toContain("ok");
    expect(res.exitCode).toBe(0);
  });
});
