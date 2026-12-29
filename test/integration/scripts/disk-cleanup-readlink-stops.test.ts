/**
 * scripts/disk-cleanup.sh must keep a clone that a process uses when a readlink stops at the
 * first path it cannot read (uutils readlink of Ubuntu 26.04). The process table is a fixture:
 * the first process is unreadable to the fake readlink, the second has a clone as its cwd.
 */
import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv, withPath } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

setDefaultTimeout(30_000);

const NOW = Date.UTC(2026, 10, 20, 12, 0, 0) / 1000;
const sha = (c: string) => c.repeat(40);

test("a clone in use stays when readlink stops at the first unreadable path", async () => {
  const root = tempDir();
  const home = join(root, "home");
  const bin = join(root, "bin");
  const deploy = join(root, "deploy/devd");
  const proc = join(root, "proc");
  for (const d of [home, bin, deploy, join(root, "scratch")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, "docker"), '#!/bin/sh\n[ "$1" = ps ]\n', { mode: 0o755 });
  writeFileSync(join(bin, "devd"), "#!/bin/sh\nexit 2\n", { mode: 0o755 });
  // Stops at the first path of process 100, as the readlink of uutils coreutils does.
  writeFileSync(
    join(bin, "readlink"),
    `#!/bin/bash\nfor a in "$@"; do\n  case "$a" in */100/*) exit 1 ;; esac\n  "$(PATH=/usr/bin:/bin command -v readlink)" "$a" || exit 1\ndone\n`,
    { mode: 0o755 },
  );
  const names = ["1", "2", "3", "4", "5", "6"].map((c, i) => join(deploy, `${sha(c)}-${i}`));
  names.forEach((name, i) => {
    mkdirSync(join(name, ".git"), { recursive: true });
    writeFileSync(join(name, "file.txt"), "x".repeat(5000));
    const t = new Date((NOW - (names.length - i) * 86400) * 1000);
    utimesSync(name, t, t);
  });
  const [used = "", unused = ""] = names;
  mkdirSync(join(proc, "100", "fd"), { recursive: true });
  symlinkSync(root, join(proc, "100", "cwd"));
  mkdirSync(join(proc, "200", "fd"), { recursive: true });
  symlinkSync(used, join(proc, "200", "cwd"));
  const res = await exec({
    cmd: "bash",
    args: [join(REPO_ROOT, "scripts/disk-cleanup.sh"), "--apply"],
    purpose: "test: run the disk cleanup with a readlink that stops early",
    // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
    timeoutMs: 20_000,
    env: childEnv(home, {
      HOME: home,
      TMPDIR: join(root, "scratch"),
      DEVD_CLEANUP_CONFIG: join(REPO_ROOT, "test/fixtures/disk-cleanup-config.json"),
      PATH: withPath(bin),
      DEVD_CLEANUP_NOW: String(NOW),
      DEVD_CLEANUP_FREE_BYTES: String(10 ** 15),
      DEVD_CLEANUP_PROC: proc,
      DEVD_CLEANUP_DEPLOY: deploy,
      DEVD_CLEANUP_COORD: join(root, "coordination"),
      DEVD_CLEANUP_PMV: join(root, "pmv"),
      DEVD_CLEANUP_TMP: join(root, "tmp"),
    }),
  });
  expect(res.exitCode).toBe(0);
  expect(existsSync(used)).toBe(true);
  expect(existsSync(unused)).toBe(false);
});
