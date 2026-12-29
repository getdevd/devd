/** The gate runner removes the run folders a killed run left on /dev/shm and keeps live ones. */
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runSync } from "../../../src/core/run.ts";
import { childEnv, tool } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ROOT = join(import.meta.dir, "../../..");
const SMALL_FILE = "test/unit/replay-set.test.ts";

test("a gate run sweeps dead run folders and keeps every folder in use", () => {
  const home = tempDir();
  const shm = tempDir();
  const elsewhere = tempDir();
  const target = tempDir();
  writeFileSync(join(target, "keep.txt"), "target\n");

  const dead = join(shm, "devd-test-dead");
  mkdirSync(dead);
  writeFileSync(join(dead, "big.bin"), Buffer.alloc(1024 * 1024));
  const live = join(shm, "devd-test-live");
  mkdirSync(live);
  const open = join(shm, "devd-test-open");
  mkdirSync(open);
  const held = join(open, "held.txt");
  writeFileSync(held, "intact\n");
  const other = join(shm, "other-name");
  mkdirSync(other);
  const link = join(shm, "devd-test-link");
  symlinkSync(target, link);

  // The shell opens the file (and sits in its cwd) before it forks the holder, and the holder
  // inherits both at the fork. The shell prints the pid after the fork and ends, so the
  // holder uses its folder before the gate run starts: no wait is needed.
  const holderEnv = childEnv(home);
  const start = (cwd: string, script: string, arg: string): number => {
    const r = runSync([tool("sh"), "-c", script, "sh", arg], {
      env: holderEnv,
      cwd,
      // hygiene-allow real-deadline: a kill limit for a shell that ends at once; it never fires.
      timeoutMs: 10_000,
    });
    return Number(r.stdout.trim());
  };
  // hygiene-allow real-deadline: the holder hangs until the test kills it.
  const livePid = start(live, "sleep 120 >/dev/null 2>&1 </dev/null & echo $!", "");
  const openPid = start(
    elsewhere,
    // hygiene-allow real-deadline: the holder hangs until the test kills it.
    'exec 7<>"$1"; sleep 120 >/dev/null 2>&1 </dev/null & echo $!',
    held,
  );
  try {
    expect(livePid).toBeGreaterThan(0);
    expect(openPid).toBeGreaterThan(0);
    const env = childEnv(home, {
      DEVD_TEST_RUN_SHM: shm,
      DEVD_GATE_LOCK: join(home, "gate.lock"),
      DEVD_TEST_RUN_LOCK_WAIT: "5",
      // The sweep runs before admission and the test reads nothing from it. An empty CPU
      // snapshot and a zero load admit the inner run at once, so a busy outer gate does not
      // add the wait of a widened admission sample.
      DEVD_TEST_RUN_SNAP_CMD: "true",
      DEVD_TEST_RUN_LOAD: "0",
    });
    delete env.TMPDIR;
    delete env.DEVD_TEST_RUN;
    const run = runSync([tool("bash"), "scripts/test-run.sh", SMALL_FILE], {
      env,
      cwd: ROOT,
      // hygiene-allow real-deadline: a kill limit for a gate run that ends by itself; it never fires.
      timeoutMs: 100_000,
    });
    const out = run.stdout;
    expect(out).toContain(`shm-sweep: removed ${dead} (left by a dead run, `);
    expect(out).toContain(`shm-sweep: kept ${live} (in use by a live process, `);
    expect(out).toContain(`shm-sweep: kept ${open} (in use by a live process, `);
    expect(out).toContain(`shm-sweep: kept ${link} (a symlink, `);
    expect(out).not.toContain(other);
    expect(existsSync(dead)).toBe(false);
    expect(existsSync(live)).toBe(true);
    expect(existsSync(open)).toBe(true);
    expect(readFileSync(held, "utf8")).toBe("intact\n");
    expect(existsSync(other)).toBe(true);
    expect(readFileSync(join(target, "keep.txt"), "utf8")).toBe("target\n");
  } finally {
    for (const pid of [livePid, openPid]) if (pid > 0) process.kill(pid, "SIGKILL");
  }
}, 120_000);
