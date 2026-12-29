import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { dbSafetyDaily } from "../../../src/tick/db-safety.ts";
import { boundedGitIn } from "../../helpers/bounded-git.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

describe("a job that a test started ends before the test ends", () => {
  test("dbSafetyDaily returns with each backup compressed and no job file left", () => {
    const dir = tempDir();
    const opened = Store.open(join(dir, "devd.db"), new FakeClock(Date.UTC(2026, 11, 10, 3)));
    if (!opened.ok) throw new Error(opened.error.kind);
    const backupDir = join(dir, "backups");
    expect(
      dbSafetyDaily({
        store: opened.value,
        backupDir,
        now: Date.UTC(2026, 11, 10, 3),
        version: "1",
      }),
    ).toBe("ok");
    opened.value.close();
    const names = readdirSync(backupDir);
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^devd-\d{8}T\d{6}Z\.db\.gz$/);
  });

  test("git maintenance in a test child's environment packs in the foreground", async () => {
    const repo = tempDir();
    await boundedGitIn(repo, "init", "-q");
    // Above the pack limit (gc.autoPackLimit 50): one pack for each commit. The build runs no
    // automatic gc of its own.
    for (let i = 0; i < 55; i++) {
      writeFileSync(join(repo, "f"), `${i}\n`);
      await boundedGitIn(repo, "add", "f");
      await boundedGitIn(repo, "-c", "gc.auto=0", "commit", "-q", "-m", `c${i}`);
      await boundedGitIn(repo, "repack", "-q");
    }
    const count = () =>
      readdirSync(join(repo, ".git/objects/pack")).filter((n) => n.endsWith(".pack")).length;
    const before = count();
    expect(before).toBeGreaterThan(50);
    const res = await exec({
      cmd: "git",
      args: ["maintenance", "run", "--auto"],
      purpose: "test: git maintenance",
      // hygiene-allow real-deadline: a kill limit; git maintenance ends at once.
      timeoutMs: 20_000,
      cwd: repo,
      env: childEnv(repo),
    });
    expect(res.exitCode).toBe(0);
    expect(existsSync(join(repo, ".git/gc.pid"))).toBe(false);
    expect(count()).toBeLessThan(before);
  });

  test("a gate run a test starts sweeps no folder of the real /dev/shm", () => {
    const home = tempDir();
    const env = childEnv(home);
    expect(env.DEVD_TEST_RUN_SHM).toBe(join(home, "no-shm"));
    expect(existsSync(join(home, "no-shm"))).toBe(false);
  });
});
