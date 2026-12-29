/**
 * scripts/disk-cleanup.sh and old system tmp entries that hold a symlink. The tmp root is a temporary
 * folder (DEVD_CLEANUP_TMPROOT); no real /tmp entry is touched.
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
setDefaultTimeout(60_000);

const children: Held[] = [];
const visible: number[] = [];
afterEach(async () => {
  visible.length = 0;
  const gone = children.splice(0);
  const pids = gone.map((c) => c.pid());
  await Promise.all(gone.map((c) => c.cancel()));
  await pollUntil(() => pids.every((p) => p === null || !existsSync(`/proc/${p}`)), 5_000);
});

async function git(cwd: string, ...args: string[]): Promise<void> {
  const r = await exec({
    cmd: "git",
    args: [
      "-c",
      "user.email=t@example.com",
      "-c",
      "user.name=t",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    cwd,
    purpose: "test: set up a git checkout",
    // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires.
    timeoutMs: 20_000,
  });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

function rig() {
  const root = tempDir();
  const home = join(root, "home");
  const bin = join(root, "bin");
  const tmp = join(root, "tmp");
  for (const d of [home, bin, tmp]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, "docker"), '#!/bin/sh\n[ "$1" = ps ]\n', { mode: 0o755 });
  writeFileSync(
    join(bin, "devd"),
    `#!/bin/sh\n[ "$*" = "card list --json --project p1" ] || exit 2\necho '[]'\n`,
    { mode: 0o755 },
  );
  const proc = join(root, "proc");
  const target = join(root, "outside.txt");
  writeFileSync(target, "keep");
  const log = join(home, ".devd/disk-cleanup.log");
  /** An entry with a file, a symlink to the outside file, and the given time. */
  const entry = (name: string, when: Date = OLD) => {
    const p = join(tmp, name);
    mkdirSync(p, { recursive: true });
    writeFileSync(join(p, "data.bin"), "x".repeat(4096));
    symlinkSync(target, join(p, "l"));
    lutimesSync(join(p, "l"), when, when);
    utimesSync(join(p, "data.bin"), when, when);
    utimesSync(p, when, when);
    return p;
  };
  /** A git checkout entry with a symlink, a remote branch that holds its commit, and an old time. */
  const checkout = async (name: string) => {
    const p = join(tmp, name);
    const up = join(root, `${name}-up`);
    mkdirSync(up, { recursive: true });
    await git(up, "init", "-q", "--bare", "-b", "main");
    mkdirSync(p, { recursive: true });
    await git(p, "init", "-q", "-b", "main");
    writeFileSync(join(p, "a.txt"), "a");
    symlinkSync(target, join(p, "l"));
    await git(p, "add", "a.txt", "l");
    await git(p, "commit", "-q", "-m", "one");
    await git(p, "remote", "add", "origin", up);
    await git(p, "push", "-q", "origin", "main");
    return p;
  };
  /** Set every file, folder and link of the tree to the old time, as the script reads it. */
  const age = async (p: string) => {
    const r = await exec({
      cmd: "find",
      args: [p, "-exec", "touch", "-h", "-d", `@${NOW - 2 * 86400}`, "{}", "+"],
      purpose: "test: age a planted tree",
      // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires.
      timeoutMs: 20_000,
    });
    if (r.exitCode !== 0) throw new Error(r.stderr);
  };
  return {
    root,
    tmp,
    target,
    entry,
    checkout,
    age,
    run: async () => {
      rmSync(proc, { recursive: true, force: true });
      mkdirSync(proc);
      for (const pid of [process.pid, ...visible])
        symlinkSync(`/proc/${pid}`, join(proc, String(pid)));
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
          PATH: withPath(bin),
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
    log: () => (existsSync(log) ? readFileSync(log, "utf8") : ""),
  };
}

describe("scripts/disk-cleanup.sh tmp entries with a symlink", () => {
  test("an old unused tree with a link goes and the target stays; guarded ones stay", async () => {
    const r = rig();
    const plain = r.entry("agx-plain");
    const young = r.entry("agx-young", YOUNG);
    const asLink = join(r.tmp, "agx-aslink");
    symlinkSync(r.root, asLink);

    const used = r.entry("agx-used");
    const held = execHeld({
      cmd: "sh",
      // hygiene-allow real-deadline: a process that only lives to be read in /proc; the test cancels it.
      args: ["-c", "exec sleep 60"],
      cwd: used,
      purpose: "test: a process that uses a tmp entry",
      // hygiene-allow real-deadline: a kill limit; the test cancels the process at its end.
      timeoutMs: 60_000,
    });
    children.push(held);
    expect(
      await pollUntil(() => {
        const pid = held.pid();
        if (pid !== null && !visible.includes(pid)) visible.push(pid);
        return (
          pid !== null &&
          existsSync(`/proc/${pid}/cmdline`) &&
          readFileSync(`/proc/${pid}/cmdline`, "utf8").startsWith("sleep")
        );
      }, 5_000),
    ).toBe(true);

    const sock = r.entry("agx-sock");
    const server = createServer();
    await new Promise<void>((ok) => server.listen(join(sock, "s.sock"), ok));
    utimesSync(sock, OLD, OLD);

    const clean = await r.checkout("agx-clean");
    await r.age(clean);
    const dirty = await r.checkout("agx-dirty");
    writeFileSync(join(dirty, "a.txt"), "changed");
    await r.age(dirty);
    const unpushed = await r.checkout("agx-unpushed");
    writeFileSync(join(unpushed, "b.txt"), "b");
    await git(unpushed, "add", "b.txt");
    await git(unpushed, "commit", "-q", "-m", "two");
    await r.age(unpushed);
    const broken = await r.checkout("agx-broken");
    writeFileSync(join(broken, ".git/HEAD"), "garbage\n");
    await r.age(broken);
    // The git directory is a link to a folder that is gone.
    const dangling = r.entry("agx-dangling");
    symlinkSync(join(r.root, "no-such-git-dir"), join(dangling, ".git"));
    await r.age(dangling);

    const res = await r.run();
    server.close();
    expect(res.code).toBe(0);
    expect(existsSync(plain)).toBe(false);
    expect(existsSync(clean)).toBe(false);
    expect(existsSync(r.target)).toBe(true);
    for (const p of [young, asLink, used, sock, dirty, unpushed, broken, dangling]) {
      expect(existsSync(p)).toBe(true);
    }
    for (const p of [dirty, unpushed, broken, dangling]) {
      const lines = res.out.split("\n").filter((l) => l.startsWith(`keep ${p}:`));
      expect(lines.length).toBe(1);
    }
  });
});
