import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv, tool } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

/**
 * Runs `scripts/release.sh` outside a git checkout with the lock held, and releases the lock
 * after `releaseAfter` seconds when it is given. Past the lock the script stops at
 * "not inside a git checkout", so no release is built.
 */
async function release(waitSeconds: number, releaseAfter: number | null) {
  const home = tempDir();
  const lock = join(home, "release.lock");
  mkdirSync(lock);
  const out = await exec({
    cmd: tool("bash"),
    args: [
      "-c",
      releaseAfter === null ? 'bash "$1"' : '(sleep "$2"; rmdir "$3") & bash "$1"',
      "wrapper",
      join(REPO_ROOT, "scripts", "release.sh"), // stops at the lock or the git check: it never builds
      String(releaseAfter),
      lock,
    ],
    purpose: "release lock wait test",
    cwd: home,
    // hygiene-allow real-deadline: a kill limit; the script ends by itself within seconds
    timeoutMs: 20_000,
    env: childEnv(home, {
      DEVD_RELEASE_BUILD_CMD: "true",
      DEVD_RELEASE_LOCK_DIR: lock,
      RELEASE_LOCK_WAIT_SECONDS: String(waitSeconds),
    }),
  });
  rmSync(lock, { recursive: true, force: true });
  return out;
}

describe("the release script and a held release lock", () => {
  test("criterion 1: waits for the lock and then runs", async () => {
    const out = await release(60, 1);
    expect(out.stderr).toContain("is held");
    // It took the lock and went on: the next check, not the lock, stopped it.
    expect(out.stderr).toContain("not inside a git checkout");
    expect(out.stderr).not.toContain("release lock busy");
    expect(out.exitCode).toBe(1);
  }, 30_000);

  test("criterion 2: exits 75 and prints 'release lock busy' when the lock stays held", async () => {
    const out = await release(2, null);
    expect(out.exitCode).toBe(75);
    expect(out.stderr.split("\n")).toContain("release lock busy");
  }, 30_000);
});
