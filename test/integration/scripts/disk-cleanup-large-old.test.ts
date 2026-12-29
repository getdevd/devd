/** The hourly cleanup removes old, unused, large unowned files: coordination, evidence and release run folders. */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv, withPath } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SCRIPT = join(REPO_ROOT, "scripts/disk-cleanup.sh");
const NOW = Date.UTC(2026, 11, 1, 12, 0, 0) / 1000;
const DAY = 86400;
const MB60 = 60 * 1024 * 1024;
setDefaultTimeout(110_000);

function rig() {
  const root = tempDir();
  const home = join(root, "home");
  const bin = join(root, "bin");
  const coord = join(root, "coordination");
  const evidence = join(root, "evidence");
  const release = join(root, "release");
  const proc = join(root, "proc");
  const log = join(root, "cleanup.log");
  for (const d of [home, bin, coord, evidence, release, proc]) mkdirSync(d, { recursive: true });
  const fakeProc = (pid: string, cwd: string) => {
    mkdirSync(join(proc, pid), { recursive: true });
    symlinkSync(cwd, join(proc, pid, "cwd"));
    writeFileSync(
      join(proc, pid, "status"),
      `Name:\tsleep\nState:\tS (sleeping)\nPPid:\t1\nUid:\t${process.getuid?.()}\t0\t0\t0\n`,
    );
  };
  fakeProc("1111", home);
  writeFileSync(join(bin, "docker"), '#!/bin/sh\n[ "$1" = ps ]\n', { mode: 0o755 });
  writeFileSync(join(bin, "devd"), '#!/bin/sh\necho "[]"\n', { mode: 0o755 });
  const age = (path: string, days: number, hours = 0) => {
    const t = new Date((NOW - days * DAY - hours * 3600) * 1000);
    utimesSync(path, t, t);
  };
  const sized = (file: string, bytes: number, days: number) => {
    writeFileSync(file, "");
    // Real blocks, so that du counts them.
    writeFileSync(file, Buffer.alloc(bytes, 1));
    age(file, days);
  };
  const coordFolder = (name: string, bytes: number, days: number) => {
    const d = join(coord, name);
    mkdirSync(d, { recursive: true });
    sized(join(d, "bin"), bytes, days);
    age(d, days);
    return d;
  };
  const git = async (cwd: string, ...a: string[]) => {
    const res = await exec({
      cmd: "git",
      args: ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...a],
      purpose: "test: prepare a git repo for the large-old cleanup",
      // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires.
      timeoutMs: 5_000,
      env: childEnv(join(root, "githome"), {
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      }),
    });
    expect(res.exitCode).toBe(0);
    return res.stdout;
  };
  // Ages a whole tree: files, directories and git metadata.
  const ageTree = async (dir: string, days: number): Promise<void> => {
    const { readdirSync, lstatSync } = await import("node:fs");
    const stamp = new Date((NOW - days * DAY) * 1000);
    const walk = (d: string): void => {
      for (const e of readdirSync(d)) {
        const p = join(d, e);
        if (lstatSync(p).isDirectory()) walk(p);
        utimesSync(p, stamp, stamp);
      }
      utimesSync(d, stamp, stamp);
    };
    walk(dir);
  };
  // The allocated bytes of an entry, as du reports them.
  const allocated = async (path: string): Promise<number> => {
    const res = await exec({
      cmd: "du",
      args: ["-sk", path],
      purpose: "test: measure an entry before the cleanup removes it",
      // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires.
      timeoutMs: 5_000,
      env: childEnv(home, {}),
    });
    return Number(res.stdout.split("\t")[0]) * 1024;
  };
  let originMade = false;
  const origin = join(root, "origin.git");
  const releaseClone = async (id: string, days: number) => {
    if (!originMade) {
      originMade = true;
      mkdirSync(join(root, "githome"), { recursive: true });
      const seed = join(root, "seed");
      await git(root, "init", "-q", "-b", "main", seed);
      writeFileSync(join(seed, "a.txt"), "a");
      await git(seed, "add", "-A");
      await git(seed, "commit", "-q", "-m", "c");
      await git(root, "clone", "-q", "--bare", seed, origin);
    }
    const d = join(release, "p", id);
    mkdirSync(join(release, "p"), { recursive: true });
    await git(root, "clone", "-q", "--no-hardlinks", origin, d);
    await ageTree(d, days);
    return d;
  };
  const run = async (args: string[]) => {
    const res = await exec({
      cmd: "bash",
      args: [SCRIPT, ...args],
      purpose: "test: run the disk cleanup on large old unowned files",
      // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires.
      timeoutMs: 20_000,
      env: childEnv(home, {
        HOME: home,
        DEVD_CLEANUP_CONFIG: join(REPO_ROOT, "test/fixtures/disk-cleanup-config.json"),
        PATH: withPath(bin),
        DEVD_CLEANUP_NOW: String(NOW),
        DEVD_CLEANUP_FREE_BYTES: String(10 ** 15),
        DEVD_CLEANUP_FLOOR_BYTES: String(10 ** 9),
        DEVD_CLEANUP_PROC: proc,
        DEVD_CLEANUP_LOG: log,
        DEVD_CLEANUP_COORD: coord,
        DEVD_CLEANUP_EVIDENCE: evidence,
        DEVD_CLEANUP_RELEASE: release,
        DEVD_CLEANUP_DEPLOY: join(root, "deploy"),
        DEVD_CLEANUP_PMV: join(root, "pmv"),
        DEVD_CLEANUP_TMP: join(root, "tmp"),
        DEVD_CLEANUP_TMPROOT: join(root, "tmproot"),
        DEVD_CLEANUP_REPORTED: join(root, "reported"),
      }),
    });
    return `${res.stdout}\n${res.stderr}`;
  };
  return {
    root,
    coord,
    evidence,
    release,
    log,
    age,
    ageTree,
    allocated,
    sized,
    coordFolder,
    releaseClone,
    git,
    fakeProc,
    run,
  };
}

describe("scripts/disk-cleanup.sh large old unowned files", () => {
  test("old large entries go, and everything else stays", async () => {
    const r = rig();
    const gone = [
      r.coordFolder("old-bin", MB60, 8),
      join(r.evidence, "snap.db"),
      await r.releaseClone("r-1", 8),
    ];
    r.sized(join(r.evidence, "snap.db"), MB60, 8);
    const stays = [
      r.coordFolder("young-bin", MB60, 2),
      r.coordFolder("small", 1024 * 1024, 8),
      r.coordFolder("with-git", MB60, 8),
      r.coordFolder("recent-file", MB60, 8),
      r.coordFolder("in-use", MB60, 8),
      await r.releaseClone("r-young", 2),
      await r.releaseClone("r-unpushed", 8),
      await r.releaseClone("r-dirty", 8),
      join(r.evidence, "notes.txt"),
      join(r.evidence, "young.db"),
    ];
    r.sized(join(r.evidence, "young.db"), MB60, 2);
    r.sized(join(r.evidence, "notes.txt"), MB60, 8);
    mkdirSync(join(r.coord, "with-git", ".git"));
    r.age(join(r.coord, "with-git"), 8);
    r.sized(join(r.coord, "recent-file", "note.txt"), 10, 0);
    r.fakeProc("2222", join(r.coord, "in-use"));
    const unpushed = join(r.release, "p", "r-unpushed");
    writeFileSync(join(unpushed, "b.txt"), "b");
    await r.git(unpushed, "add", "-A");
    await r.git(unpushed, "commit", "-q", "-m", "local");
    await r.ageTree(unpushed, 8);
    const dirty = join(r.release, "p", "r-dirty");
    writeFileSync(join(dirty, "new.txt"), "n");
    await r.ageTree(dirty, 8);

    const out = await r.run(["--apply"]);
    for (const p of gone) expect(existsSync(p)).toBe(false);
    for (const p of stays) expect(existsSync(p)).toBe(true);
    expect(out).toContain("category=releases");
  });

  test("the log says what went, and a run without apply removes nothing", async () => {
    const r = rig();
    const a = r.coordFolder("old-bin", MB60, 8);
    r.sized(join(r.evidence, "snap.db"), MB60, 8);
    const c = await r.releaseClone("r-1", 8);
    const entries = [a, join(r.evidence, "snap.db"), c];
    let expected = 0;
    for (const e of entries) expected += await r.allocated(e);
    const dry = await r.run([]);
    for (const p of [a, join(r.evidence, "snap.db"), c]) {
      expect(dry).toContain(`would remove: ${p}`);
      expect(existsSync(p)).toBe(true);
    }
    await r.run(["--apply"]);
    const { readFileSync } = await import("node:fs");
    const lines = readFileSync(r.log, "utf8")
      .split("\n")
      .filter((l) => l.includes("category=releases"));
    const line = lines[lines.length - 1] ?? "";
    for (const p of [a, join(r.evidence, "snap.db"), c]) expect(line).toContain(`${p}:`);
    expect(line).toContain("removed=");
    const freed = Number(/freed_bytes=(\d+)/.exec(line)?.[1]);
    // Within one 4 KiB block for each of the three entries.
    expect(Math.abs(freed - expected)).toBeLessThanOrEqual(3 * 4096);
  });
});
