/**
 * scripts/disk-cleanup.sh and the sweep of old scratch entries directly under the system tmp
 * folder. The tmp root is a temporary folder (DEVD_CLEANUP_TMPROOT); no real /tmp entry is
 * touched. The processes are real `sleep` children, read through the real /proc.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { exec, execHeld, type Held, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv, withPath } from "../../helpers/env.ts";
import { pollUntil } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SCRIPT = join(REPO_ROOT, "scripts/disk-cleanup.sh");
const NOW = Date.UTC(2026, 10, 20, 12, 0, 0) / 1000;
const OLD = new Date((NOW - 2 * 86400) * 1000);
const YOUNG = new Date((NOW - 3600) * 1000);
// Setup, two 5 s process waits, one 30 s cleanup run and the cancel of the children.
setDefaultTimeout(60_000);

const children: Held[] = [];
/** Pids the script may see in its process table: the test's own children it started for the case. */
const visible: number[] = [];
afterEach(async () => {
  visible.length = 0;
  const gone = children.splice(0);
  const pids = gone.map((c) => c.pid());
  await Promise.all(gone.map((c) => c.cancel()));
  // A dying process is still in /proc with an unreadable directory; the next test must not see it.
  await pollUntil(() => pids.every((p) => p === null || !existsSync(`/proc/${p}`)), 5_000);
});

function rig() {
  const root = tempDir();
  const home = join(root, "home");
  const bin = join(root, "bin");
  const tmp = join(root, "tmp");
  for (const d of [home, bin, tmp, join(root, "empty")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, "docker"), '#!/bin/sh\n[ "$1" = ps ]\n', { mode: 0o755 });
  writeFileSync(
    join(bin, "devd"),
    `#!/bin/sh\n[ "$*" = "card list --json --project p1" ] || exit 2\necho '[]'\n`,
    { mode: 0o755 },
  );
  const proc = join(root, "proc");
  /** Stub process entries: a status, a name and a command line, and no readable working directory. */
  const stubs: { pid: number; comm: string; cmdline: string }[] = [];
  const log = join(home, ".devd/disk-cleanup.log");
  /** A scratch folder with a file in it, `old` or young by its own time. */
  const scratch = (name: string, old = true) => {
    const p = join(tmp, name);
    mkdirSync(p, { recursive: true });
    writeFileSync(join(p, "data.bin"), "x".repeat(4096));
    utimesSync(join(p, "data.bin"), old ? OLD : YOUNG, old ? OLD : YOUNG);
    utimesSync(p, old ? OLD : YOUNG, old ? OLD : YOUNG);
    return p;
  };
  return {
    root,
    tmp,
    scratch,
    stubs,
    log,
    run: async (extraBin?: string) => {
      // The script reads a process table of its own: this test process and the children the case
      // lists, never the host's. A process of another user session cannot change the result.
      rmSync(proc, { recursive: true, force: true });
      mkdirSync(proc);
      for (const pid of [process.pid, ...visible])
        symlinkSync(`/proc/${pid}`, join(proc, String(pid)));
      for (const { pid, comm, cmdline } of stubs) {
        const d = join(proc, String(pid));
        mkdirSync(d);
        writeFileSync(
          join(d, "status"),
          `Name:\t${comm}\nState:\tS (sleeping)\nPPid:\t1\nUid:\t${process.getuid?.()}\t0\t0\t0\n`,
        );
        writeFileSync(join(d, "comm"), `${comm}\n`);
        writeFileSync(join(d, "cmdline"), cmdline.split(" ").join("\0"));
      }
      const res = await exec({
        cmd: "bash",
        args: [SCRIPT, "--apply"],
        purpose: "test: run the disk cleanup on a temporary tmp root",
        // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires.
        timeoutMs: 30_000,
        env: childEnv(home, {
          HOME: home,
          DEVD_CLEANUP_CONFIG: join(REPO_ROOT, "test/fixtures/disk-cleanup-config.json"),
          DEVD_CLEANUP_PROC: proc,
          PATH: withPath(extraBin === undefined ? bin : `${extraBin}:${bin}`),
          DEVD_CLEANUP_NOW: String(NOW),
          DEVD_CLEANUP_TMPROOT: tmp,
          DEVD_CLEANUP_DEPLOY: join(root, "none-deploy"),
          DEVD_CLEANUP_COORD: join(root, "none-coord"),
          DEVD_CLEANUP_PMV: join(root, "none-pmv"),
          DEVD_CLEANUP_TMP: join(root, "none-tmp"),
        }),
      });
      return { code: res.exitCode ?? -1, out: `${res.stdout}\n${res.stderr}` };
    },
    releases: () =>
      readFileSync(log, "utf8")
        .split("\n")
        .find((l) => l.includes("category=releases ")) ?? "",
  };
}

async function sleeper(cwd: string, stdinFile?: string): Promise<void> {
  const held = execHeld({
    cmd: "sh",
    // hygiene-allow real-deadline: a process that only lives to be read in /proc; the test cancels it.
    args: ["-c", stdinFile === undefined ? "exec sleep 60" : `exec sleep 60 <${stdinFile}`],
    cwd,
    purpose: "test: a process that uses a scratch entry",
    // hygiene-allow real-deadline: a kill limit; the test cancels the process at its end.
    timeoutMs: 60_000,
  });
  children.push(held);
  const started = await pollUntil(() => {
    const pid = held.pid();
    if (pid !== null && !visible.includes(pid)) visible.push(pid);
    return (
      pid !== null &&
      existsSync(`/proc/${pid}/cmdline`) &&
      readFileSync(`/proc/${pid}/cmdline`, "utf8").startsWith("sleep")
    );
  }, 5_000);
  if (!started) throw new Error("the test process did not start");
}

const NAMES = ["ppcheck_test", "acmeco_verify", "roadmap-eval-1", "pp_verify"];

describe("scripts/disk-cleanup.sh tmp scratch", () => {
  test("old scratch entries go, and each is logged with its size", async () => {
    const r = rig();
    const paths = NAMES.map((n) => r.scratch(n));
    const res = await r.run();
    expect(res.code).toBe(0);
    for (const p of paths) {
      expect(existsSync(p)).toBe(false);
      expect(r.releases()).toMatch(new RegExp(`${p}:[1-9][0-9]*`));
    }
  });

  test("a young entry stays; so do entries a live process uses", async () => {
    const r = rig();
    const young = r.scratch("pp_verify", false);
    const byCwd = r.scratch("ppcheck_cwd");
    const byFile = r.scratch("acmeco_verify_file");
    const gone = r.scratch("roadmap-eval-2");
    await sleeper(byCwd);
    await sleeper(join(r.root, "empty"), join(byFile, "data.bin"));
    await r.run();
    expect(existsSync(young)).toBe(true);
    expect(existsSync(byCwd)).toBe(true);
    expect(existsSync(byFile)).toBe(true);
    expect(existsSync(gone)).toBe(false);
  });

  test("a symlink is not followed and another user's entry stays", async () => {
    const r = rig();
    const target = join(r.root, "target");
    mkdirSync(target);
    writeFileSync(join(target, "sentinel"), "keep");
    symlinkSync(target, join(r.tmp, "roadmap-eval-link"));
    utimesSync(join(r.tmp, "roadmap-eval-link"), OLD, OLD);
    const other = r.scratch("other_dir");
    const claude = r.scratch(`claude-${process.getuid?.()}`);
    const res = await r.run();
    expect(res.code).toBe(0);
    expect(readFileSync(join(target, "sentinel"), "utf8")).toBe("keep");
    // An old entry of this user goes whatever its name (see disk-cleanup-tmp-age.test.ts).
    expect(existsSync(other)).toBe(false);
    expect(existsSync(claude)).toBe(true);

    // To the script this user is another one, so every entry is another user's file.
    const r2 = rig();
    const foreign = r2.scratch("ppcheck_test");
    const stub = join(r2.root, "idbin");
    mkdirSync(stub);
    writeFileSync(join(stub, "id"), "#!/bin/sh\necho 999999\n", { mode: 0o755 });
    await r2.run(stub);
    expect(existsSync(foreign)).toBe(true);
  });

  /** A process of this user that hides its working directory, as PR_SET_DUMPABLE=0 does. */
  async function hiddenProcess(r: ReturnType<typeof rig>): Promise<number> {
    const held = execHeld({
      cmd: process.execPath,
      // hygiene-allow real-deadline: a process that only lives to be read in /proc; the test cancels it.
      args: [
        "-e",
        `import { dlopen } from "bun:ffi";
dlopen("libc.so.6", { prctl: { args: ["int", "u64", "u64", "u64", "u64"], returns: "int" } }).symbols.prctl(4, 0, 0, 0, 0);
setTimeout(() => {}, 60000);`,
      ],
      cwd: join(r.root, "empty"),
      purpose: "test: a process that hides its working directory",
      // hygiene-allow real-deadline: a kill limit; the test cancels the process at its end.
      timeoutMs: 60_000,
    });
    children.push(held);
    const hidden = await pollUntil(() => {
      const pid = held.pid();
      if (pid === null) return false;
      try {
        readlinkSync(`/proc/${pid}/cwd`);
        return false;
      } catch {
        return existsSync(`/proc/${pid}`);
      }
    }, 5_000);
    const pid = held.pid();
    if (!hidden || pid === null) throw new Error("the test process did not hide its directory");
    return pid;
  }

  test("every entry stays while a live process of this user cannot be inspected", async () => {
    const r = rig();
    const old = r.scratch("ppcheck_test");
    visible.push(await hiddenProcess(r));
    await r.run();
    expect(existsSync(old)).toBe(true);
  });

  test("a hidden process outside the script's process table does not keep old entries", async () => {
    const r = rig();
    const old = r.scratch("ppcheck_test");
    await hiddenProcess(r);
    const res = await r.run();
    expect(res.code).toBe(0);
    expect(existsSync(old)).toBe(false);
  });

  test("an ssh helper of tailscaled with an unreadable directory does not keep old entries", async () => {
    const r = rig();
    const old = r.scratch("ppcheck_test");
    r.stubs.push({ pid: 999001, comm: "tailscaled", cmdline: "tailscaled be-child ssh-monitor" });
    const res = await r.run();
    expect(res.code).toBe(0);
    expect(existsSync(old)).toBe(false);
  });

  test("a stub of another name with an unreadable directory still keeps every entry", async () => {
    const r = rig();
    const old = r.scratch("ppcheck_test");
    r.stubs.push({
      pid: 999001,
      comm: "other-helper",
      cmdline: "other-helper be-child ssh-monitor",
    });
    await r.run();
    expect(existsSync(old)).toBe(true);
  });

  test("a tailscaled stub without be-child and an unreadable directory still keeps every entry", async () => {
    const r = rig();
    const old = r.scratch("ppcheck_test");
    r.stubs.push({ pid: 999002, comm: "tailscaled", cmdline: "tailscaled run" });
    await r.run();
    expect(existsSync(old)).toBe(true);
  });

  test("a removal that fails is logged and the script goes on", async () => {
    const r = rig();
    const stuck = r.scratch("ppcheck_stuck");
    // An `rm` that fails for the one path and runs the real one for every other.
    const stub = join(r.root, "rmbin");
    mkdirSync(stub);
    writeFileSync(
      join(stub, "rm"),
      `#!/bin/sh\nfor a in "$@"; do case "$a" in *ppcheck_stuck) exit 1 ;; esac; done\nexec /bin/rm "$@"\n`,
      { mode: 0o755 },
    );
    const next = r.scratch("pp_verify");
    const res = await r.run(stub);
    expect(res.code).toBe(0);
    expect(existsSync(next)).toBe(false);
    expect(r.releases()).toContain(`failed=${stuck}`);
  });
});
