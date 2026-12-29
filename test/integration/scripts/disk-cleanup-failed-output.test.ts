/**
 * scripts/disk-cleanup.sh and the saved output of failed runs under push-output/. The home and
 * every folder the script reads are temporary; the times are fake (DEVD_CLEANUP_NOW).
 */
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv, withPath } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SCRIPT = join(REPO_ROOT, "scripts/disk-cleanup.sh");
const NOW = Date.UTC(2026, 10, 26, 12, 0, 0) / 1000;
const DAY = 86400;

test("saved failure output younger than 7 days stays and older goes, whatever its card", async () => {
  const root = tempDir();
  const home = join(root, "home");
  const bin = join(root, "bin");
  const out = join(home, ".devd", "push-output");
  for (const d of [home, bin, out, join(root, "proc")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, "docker"), '#!/bin/sh\n[ "$1" = ps ]\n', { mode: 0o755 });
  writeFileSync(
    join(bin, "devd"),
    `#!/bin/sh\n[ "$*" = "card list --json --project p1" ] || exit 2\necho '[]'\n`,
    {
      mode: 0o755,
    },
  );
  const saved = (name: string, ageDays: number) => {
    const dir = join(out, name);
    mkdirSync(dir);
    writeFileSync(join(dir, "output.txt"), "x".repeat(4096));
    const at = new Date((NOW - ageDays * DAY) * 1000);
    utimesSync(dir, at, at);
    return dir;
  };
  const six = saved("MOX-1-1-aaaaaa", 6.9);
  const eight = saved("MOX-2-1-bbbbbb", 7.1);
  const month = saved("MOX-3-1-cccccc", 30);
  // A symlink is never followed, even when old.
  const target = join(root, "target");
  mkdirSync(target);
  symlinkSync(target, join(out, "MOX-4-link"));
  const res = await exec({
    cmd: "bash",
    args: [SCRIPT, "--apply"],
    purpose: "test: run the disk cleanup over saved failure output",
    // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires.
    timeoutMs: 30_000,
    env: childEnv(home, {
      HOME: home,
      DEVD_CLEANUP_CONFIG: join(REPO_ROOT, "test/fixtures/disk-cleanup-config.json"),
      PATH: withPath(bin),
      DEVD_CLEANUP_NOW: String(NOW),
      DEVD_CLEANUP_PROC: join(root, "proc"),
      DEVD_CLEANUP_TMPROOT: join(root, "none-tmp"),
      DEVD_CLEANUP_DEPLOY: join(root, "none-deploy"),
      DEVD_CLEANUP_COORD: join(root, "none-coord"),
      DEVD_CLEANUP_PMV: join(root, "none-pmv"),
      DEVD_CLEANUP_TMP: join(root, "none-scratch"),
    }),
  });
  expect(res.exitCode).toBe(0);
  expect(existsSync(six)).toBe(true);
  expect(existsSync(eight)).toBe(false);
  expect(existsSync(month)).toBe(false);
  expect(existsSync(join(out, "MOX-4-link"))).toBe(true);
  expect(res.stdout).toMatch(/category=failed-output freed_bytes=[1-9]/);
});
