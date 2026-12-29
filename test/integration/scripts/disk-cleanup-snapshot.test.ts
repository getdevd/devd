/**
 * scripts/disk-cleanup.sh reads the process table once per run. The number of programs it
 * starts must not grow with the number of processes on the host: a busy host with hundreds
 * of processes made the sweep of six clones slow enough to fail a full gate.
 */
import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv, withPath } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

setDefaultTimeout(30_000);

test("the process snapshot reads the processes in a bounded number of readlink calls", async () => {
  const root = tempDir();
  const home = join(root, "home");
  const bin = join(root, "bin");
  const calls = join(root, "readlink-calls");
  for (const d of [home, bin, join(root, "deploy")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, "docker"), '#!/bin/sh\n[ "$1" = ps ]\n', { mode: 0o755 });
  writeFileSync(join(bin, "devd"), "#!/bin/sh\nexit 2\n", { mode: 0o755 });
  writeFileSync(
    join(bin, "readlink"),
    `#!/bin/bash\ncase "$*" in */exe*) echo x >>${calls} ;; esac\nexec "$(PATH=/usr/bin:/bin command -v readlink)" "$@"\n`,
    { mode: 0o755 },
  );
  writeFileSync(calls, "");
  // A process table of 40 entries, so the count does not depend on the host.
  const proc = join(root, "proc");
  for (let pid = 100; pid < 140; pid++) {
    mkdirSync(join(proc, String(pid), "fd"), { recursive: true });
    symlinkSync(root, join(proc, String(pid), "cwd"));
    symlinkSync(join(bin, "docker"), join(proc, String(pid), "exe"));
  }
  const res = await exec({
    cmd: "bash",
    args: [join(REPO_ROOT, "scripts/disk-cleanup.sh"), "--apply"],
    purpose: "test: count the readlink calls of the process snapshot",
    // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
    timeoutMs: 20_000,
    env: childEnv(home, {
      HOME: home,
      PATH: withPath(bin),
      DEVD_CLEANUP_PROC: proc,
      DEVD_CLEANUP_DEPLOY: join(root, "deploy"),
      DEVD_CLEANUP_COORD: join(root, "coordination"),
      DEVD_CLEANUP_PMV: join(root, "pmv"),
      DEVD_CLEANUP_TMP: join(root, "tmp"),
    }),
  });
  expect(res.exitCode).toBe(0);
  const n = readFileSync(calls, "utf8").split("\n").filter(Boolean).length;
  expect(n).toBeGreaterThan(0);
  expect(n).toBeLessThanOrEqual(20);
});
