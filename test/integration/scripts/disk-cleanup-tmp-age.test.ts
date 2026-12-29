/**
 * scripts/disk-cleanup.sh and the sweep of the system tmp folder by age and use, whatever the name. The tmp root is a temporary folder (DEVD_CLEANUP_TMPROOT); no real /tmp entry is
 * touched. The processes are real `sleep` children, read through the real /proc.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  lutimesSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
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
    utimesSync(p, old ? OLD : YOUNG, old ? OLD : YOUNG);
    return p;
  };
  return {
    root,
    tmp,
    scratch,
    stubs,
    log,
    run: async (extraBin?: string, apply = true) => {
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
        args: apply ? [SCRIPT, "--apply"] : [SCRIPT],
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

const UID = process.getuid?.() ?? 0;
const KB4 = 4096;

/** An entry with a file of 4 KiB; the folder and the file both take the given time. */
function plant(r: ReturnType<typeof rig>, rel: string, when: Date): string {
  const p = join(r.tmp, rel);
  mkdirSync(p, { recursive: true });
  writeFileSync(join(p, "data.bin"), "x".repeat(KB4));
  utimesSync(join(p, "data.bin"), when, when);
  utimesSync(p, when, when);
  return p;
}

describe("scripts/disk-cleanup.sh tmp sweep by age and use", () => {
  test("old unheld entries go whatever the name; live and special ones stay", async () => {
    const r = rig();
    const bin = plant(r, "agt9-bin", OLD);
    const file = join(r.tmp, "x.tgz");
    writeFileSync(file, "y".repeat(KB4));
    utimesSync(file, OLD, OLD);
    mkdirSync(join(r.tmp, `claude-${UID}/s`), { recursive: true });
    const dead = plant(r, `claude-${UID}/s/dead`, OLD);
    const hidden = plant(r, ".agt9-hidden", OLD);
    const young = plant(r, "agt9-new", YOUNG);
    // The folder time is old, a file inside is new.
    const inner = plant(r, "agt9-inner", OLD);
    writeFileSync(join(inner, "new.bin"), "n");
    utimesSync(join(inner, "new.bin"), YOUNG, YOUNG);
    utimesSync(inner, OLD, OLD);
    const held = plant(r, "agt9-held", OLD);
    await sleeper(held);
    const sock = plant(r, "agt9-sock", OLD);
    const server = createServer();
    await new Promise<void>((ok) => server.listen(join(sock, "s.sock"), ok));
    utimesSync(sock, OLD, OLD);
    const link = join(r.tmp, "agt9-link");
    symlinkSync(r.root, link);
    const target = join(r.root, "outside.txt");
    writeFileSync(target, "keep");
    const withLink = plant(r, "agt9-withlink", OLD);
    symlinkSync(target, join(withLink, "l"));
    lutimesSync(join(withLink, "l"), OLD, OLD);
    utimesSync(withLink, OLD, OLD);

    // The size of the five entries, measured before the run by `du`.
    const sizes = await Promise.all(
      [bin, file, dead, hidden, withLink].map(async (p) => {
        const du = await exec({
          cmd: "du",
          args: ["-sk", p],
          purpose: "test: the size of a planted entry",
          // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires.
          timeoutMs: 10_000,
        });
        return Number(du.stdout.split("\t")[0]) * 1024;
      }),
    );
    const planted = sizes.reduce((a, b) => a + b, 0);
    const res = await r.run();
    server.close();
    expect(res.code).toBe(0);
    const gone = [bin, file, dead, hidden, withLink];
    for (const p of gone) expect(existsSync(p)).toBe(false);
    for (const p of [young, inner, held, sock, link, target]) {
      expect(existsSync(p)).toBe(true);
    }
    expect(existsSync(join(r.tmp, `claude-${UID}`))).toBe(true);
    expect(existsSync(join(r.tmp, `claude-${UID}/s`))).toBe(true);

    // C2: the log names the five entries and their size.
    const line = r.releases();
    expect(line).not.toContain("ownership_unknown");
    const removed = /removed=(\S+)/.exec(line)?.[1] ?? "";
    for (const p of gone) expect(removed).toContain(`${p}:`);
    const freed = Number(/freed_bytes=(\d+)/.exec(line)?.[1]);
    expect(Math.abs(freed - planted)).toBeLessThanOrEqual(5 * KB4);
  });

  test("a run without apply removes nothing and says what it would remove", async () => {
    const r = rig();
    const tgz = join(r.tmp, "x.tgz");
    writeFileSync(tgz, "y".repeat(KB4));
    utimesSync(tgz, OLD, OLD);
    const old = [
      tgz,
      plant(r, "agt9-bin", OLD),
      plant(r, `claude-${UID}/s/dead`, OLD),
      plant(r, ".agt9-hidden", OLD),
    ];
    const res = await r.run(undefined, false);
    expect(res.code).toBe(0);
    for (const p of old) {
      expect(existsSync(p)).toBe(true);
      expect(res.out).toContain(`would remove: ${p}`);
    }
  });

  test("an old build tree that holds a devd-temp mark two levels down still goes", async () => {
    const r = rig();
    const tree = plant(r, "agt9-marked", OLD);
    mkdirSync(join(tree, "a/b"), { recursive: true });
    writeFileSync(join(tree, "a/b/.devd-temp"), "owner=x\n");
    for (const p of [join(tree, "a/b/.devd-temp"), join(tree, "a/b"), join(tree, "a"), tree])
      utimesSync(p, OLD, OLD);
    const res = await r.run();
    expect(res.code).toBe(0);
    expect(existsSync(tree)).toBe(false);
  });
});
