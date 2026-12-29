/** Unowned coordination folders are retained even when free disk space is critical. */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv, withPath } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SCRIPT = join(REPO_ROOT, "scripts/disk-cleanup.sh");
const NOW = Date.UTC(2026, 10, 20, 12, 0, 0) / 1000;
setDefaultTimeout(30_000);

function rig(procOverride?: string) {
  const root = tempDir();
  // The fixed process table: one process of this user that works in the home folder.
  const proc = procOverride ?? join(root, "proc");
  const home = join(root, "home");
  const bin = join(root, "bin");
  const coord = join(root, "coordination");
  for (const d of [home, bin, coord]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, "docker"), '#!/bin/sh\n[ "$1" = ps ]\n', { mode: 0o755 });
  writeFileSync(
    join(bin, "devd"),
    `#!/bin/sh\n[ "$*" = "card list --json --project p1" ] || exit 2\necho '[]'\n`,
    { mode: 0o755 },
  );
  if (procOverride === undefined) {
    mkdirSync(join(proc, "1111"), { recursive: true });
    symlinkSync(home, join(proc, "1111/cwd"));
    writeFileSync(
      join(proc, "1111/status"),
      `Name:\tidle\nState:\tS (sleeping)\nPPid:\t1\nUid:\t${process.getuid?.()}\t0\t0\t0\n`,
    );
  }
  const folder = (name: string, ageDays: number) => {
    mkdirSync(join(coord, name), { recursive: true });
    writeFileSync(join(coord, name, "f.txt"), "x".repeat(5000));
    const t = new Date((NOW - ageDays * 86400) * 1000);
    utimesSync(join(coord, name), t, t);
  };
  folder("old-unused", 8);
  folder("old-used", 8);
  folder("young", 6);
  return {
    coord,
    folder,
    /** A process of this user whose working directory is the folder. */
    uses: (pid: number, dir: string) => {
      mkdirSync(join(proc, String(pid)), { recursive: true });
      symlinkSync(dir, join(proc, `${pid}/cwd`));
      writeFileSync(
        join(proc, `${pid}/status`),
        `Name:\tuser\nState:\tS (sleeping)\nPPid:\t1\nUid:\t${process.getuid?.()}\t0\t0\t0\n`,
      );
    },
    run: async (freeBytes: number) => {
      const res = await exec({
        cmd: "bash",
        args: [SCRIPT, "--apply"],
        purpose: "test: run the disk cleanup on a coordination folder",
        // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires.
        timeoutMs: 20_000,
        env: childEnv(home, {
          HOME: home,
          DEVD_CLEANUP_CONFIG: join(REPO_ROOT, "test/fixtures/disk-cleanup-config.json"),
          PATH: withPath(bin),
          DEVD_CLEANUP_NOW: String(NOW),
          DEVD_CLEANUP_FREE_BYTES: String(freeBytes),
          DEVD_CLEANUP_PROC: proc,
          DEVD_CLEANUP_COORD: coord,
          DEVD_CLEANUP_DEPLOY: join(root, "deploy"),
          DEVD_CLEANUP_PMV: join(root, "pmv"),
          DEVD_CLEANUP_TMP: join(root, "tmp"),
          DEVD_CLEANUP_TMPROOT: join(root, "tmproot"),
        }),
      });
      return res.exitCode ?? -1;
    },
  };
}

describe("scripts/disk-cleanup.sh coordination folders and the floor", () => {
  test("under the floor unowned directories stay even when old and unused", async () => {
    const r = rig();
    r.uses(2222, join(r.coord, "old-used"));
    expect(await r.run(1000)).toBe(0);
    expect(existsSync(join(r.coord, "old-unused"))).toBe(true);
    expect(existsSync(join(r.coord, "old-used"))).toBe(true);
    expect(existsSync(join(r.coord, "young"))).toBe(true);
  });

  test("under the floor a live process that cannot be read keeps every folder", async () => {
    const proc = join(tempDir(), "proc");
    // A process of this user with no readable working directory, as PR_SET_DUMPABLE=0 leaves it.
    mkdirSync(join(proc, "4242"), { recursive: true });
    writeFileSync(
      join(proc, "4242/status"),
      `Name:\thidden\nState:\tS (sleeping)\nPPid:\t1\nUid:\t${process.getuid?.()}\t0\t0\t0\n`,
    );
    const r = rig(proc);
    expect(await r.run(1000)).toBe(0);
    for (const n of ["old-unused", "old-used", "young"]) {
      expect(existsSync(join(r.coord, n))).toBe(true);
    }
  });

  test("above the floor no folder goes", async () => {
    const r = rig();
    expect(await r.run(10 ** 15)).toBe(0);
    for (const n of ["old-unused", "old-used", "young"]) {
      expect(existsSync(join(r.coord, n))).toBe(true);
    }
  });
});
