import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The deadline of each of the eight commands of the one test: 8 x 5 s = 40 s. */
const CALL_MS = 5000;
/** The test limit: the eight deadlines plus 5 s of setup. */
const TEST_MS = 45_000;

describe("scripts/dco-check.sh", () => {
  test(
    "names a commit with no Signed-off-by line, and passes once it has one",
    async () => {
      const dir = tempDir("dco-");
      const env = childEnv(dir, {
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.invalid",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.invalid",
        GIT_CONFIG_NOSYSTEM: "1",
      });
      const sh = (cmd: string, args: string[]) =>
        exec({ cmd, args, purpose: "test: dco", timeoutMs: CALL_MS, cwd: dir, env });
      await sh("git", ["init", "-q", "-b", "main"]);
      await sh("git", ["commit", "-q", "--allow-empty", "-m", "base"]);
      const base = (await sh("git", ["rev-parse", "HEAD"])).stdout.trim();
      await sh("git", ["commit", "-q", "--allow-empty", "-m", "no sign-off"]);
      const bad = (await sh("git", ["rev-parse", "HEAD"])).stdout.trim();
      const script = join(REPO_ROOT, "scripts/dco-check.sh");
      const failed = await sh("bash", [script, base, "HEAD"]);
      expect(failed.exitCode).toBe(1);
      expect(failed.stdout).toContain(bad);
      await sh("git", ["commit", "-q", "--allow-empty", "-s", "-m", "signed"]);
      const ok = await sh("bash", [script, bad, "HEAD"]);
      expect(ok.exitCode).toBe(0);
    },
    TEST_MS,
  );
});
