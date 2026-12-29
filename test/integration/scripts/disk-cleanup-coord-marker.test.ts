/** A flat coordination folder is reclaimed only through a devd marker: owner gone or age limit passed. */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv, withPath } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SCRIPT = join(REPO_ROOT, "scripts/disk-cleanup.sh");
const NOW = Date.UTC(2026, 11, 1, 12, 0, 0) / 1000;
const DAY = 86400;
setDefaultTimeout(50_000);

function rig() {
  const root = tempDir();
  const home = join(root, "home");
  const bin = join(root, "bin");
  const coord = join(root, "coordination");
  const proc = join(root, "proc");
  const told = join(root, "told.txt");
  for (const d of [home, bin, coord, proc]) mkdirSync(d, { recursive: true });
  mkdirSync(join(proc, "1111"), { recursive: true });
  symlinkSync(home, join(proc, "1111/cwd"));
  writeFileSync(
    join(proc, "1111/status"),
    `Name:\tidle\nState:\tS (sleeping)\nPPid:\t1\nUid:\t${process.getuid?.()}\t0\t0\t0\n`,
  );
  writeFileSync(join(bin, "docker"), '#!/bin/sh\n[ "$1" = ps ]\n', { mode: 0o755 });
  // MOX-1 is open; MOX-2 is Done (absent from the open list).
  writeFileSync(
    join(bin, "devd"),
    `#!/bin/sh\nif [ "$1" = tell ]; then echo "$*" >>"${told}"; exit 0; fi\n[ "$*" = "card list --json --project p1" ] || exit 2\necho '[{"id":"MOX-1","state":"In Progress"}]'\n`,
    { mode: 0o755 },
  );
  const folder = (name: string, ageDays: number, owner?: string, extra = "") => {
    const d = join(coord, name);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "f.txt"), "x".repeat(5000));
    if (owner) {
      writeFileSync(
        join(d, ".devd-temp"),
        `owner=${owner}\ncreated=${NOW - ageDays * DAY}\n${extra}`,
      );
    }
    const t = new Date((NOW - ageDays * DAY) * 1000);
    utimesSync(d, t, t);
    return d;
  };
  const run = async (args: string[], freeBytes = 10 ** 15) => {
    const res = await exec({
      cmd: "bash",
      args: [SCRIPT, ...args],
      purpose: "test: run the disk cleanup on flat coordination folders",
      // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires.
      timeoutMs: 10_000,
      env: childEnv(home, {
        HOME: home,
        DEVD_CLEANUP_CONFIG: join(REPO_ROOT, "test/fixtures/disk-cleanup-config.json"),
        PATH: withPath(bin),
        DEVD_CLEANUP_NOW: String(NOW),
        DEVD_CLEANUP_FREE_BYTES: String(freeBytes),
        DEVD_CLEANUP_FLOOR_BYTES: String(10 ** 9),
        DEVD_CLEANUP_PROC: proc,
        DEVD_CLEANUP_COORD: coord,
        DEVD_CLEANUP_DEPLOY: join(root, "deploy"),
        DEVD_CLEANUP_PMV: join(root, "pmv"),
        DEVD_CLEANUP_TMP: join(root, "tmp"),
        DEVD_CLEANUP_TMPROOT: join(root, "tmproot"),
        DEVD_CLEANUP_REPORTED: join(root, "reported"),
      }),
    });
    return `${res.stdout}\n${res.stderr}`;
  };
  const tells = () => (existsSync(told) ? readFileSync(told, "utf8") : "");
  return { root, coord, folder, run, tells };
}

describe("scripts/disk-cleanup.sh flat coordination folders", () => {
  test("a dry run says it would remove the marked folder with a gone owner only", async () => {
    const r = rig();
    r.folder("marked-gone", 40, "MOX-2", "max_age_s=99999999\n");
    r.folder("marked-live", 40, "MOX-1", "max_age_s=99999999\n");
    r.folder("unmarked", 40);
    const out = await r.run([]);
    expect(out).toContain(`would remove: ${join(r.coord, "marked-gone")}`);
    expect(out).not.toContain(`would remove: ${join(r.coord, "marked-live")}`);
    expect(out).toContain(`keep ${join(r.coord, "marked-live")}`);
    expect(out).toContain(`keep ${join(r.coord, "unmarked")}`);
    for (const n of ["marked-gone", "marked-live", "unmarked"])
      expect(existsSync(join(r.coord, n))).toBe(true);
  });

  test("apply removes the gone-owner folder and reports the unmarked one once", async () => {
    const r = rig();
    r.folder("marked-gone", 40, "MOX-2", "max_age_s=99999999\n");
    r.folder("marked-live", 40, "MOX-1", "max_age_s=99999999\n");
    r.folder("unmarked", 40);
    await r.run(["--apply"]);
    expect(existsSync(join(r.coord, "marked-gone"))).toBe(false);
    expect(existsSync(join(r.coord, "marked-live"))).toBe(true);
    expect(existsSync(join(r.coord, "unmarked"))).toBe(true);
    expect(r.tells().split(join(r.coord, "unmarked")).length - 1).toBe(1);
    await r.run(["--apply"]);
    expect(r.tells().split(join(r.coord, "unmarked")).length - 1).toBe(1);
  });

  test("a marked folder with a link out, an unsaved change or an unpushed commit stays", async () => {
    const r = rig();
    const outside = join(r.root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep.txt"), "k");
    symlinkSync(outside, join(r.folder("linked", 40, "MOX-2"), "out"));
    const gitHome = join(r.root, "githome");
    mkdirSync(gitHome);
    // An isolated home and no global or system git config: no signing or hook setting applies.
    const git = async (d: string, ...a: string[]) => {
      const res = await exec({
        cmd: "git",
        args: ["-C", d, "-c", "user.email=t@t", "-c", "user.name=t", ...a],
        purpose: "test: prepare a git repo in a coordination folder",
        // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires.
        timeoutMs: 3_000,
        env: childEnv(gitHome, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }),
      });
      expect(res.exitCode).toBe(0);
      return res.stdout;
    };
    const dirty = r.folder("dirty", 40, "MOX-2");
    await git(dirty, "init", "-q");
    writeFileSync(join(dirty, "new.txt"), "n");
    const unpushed = r.folder("unpushed", 40, "MOX-2");
    await git(unpushed, "init", "-q");
    await git(unpushed, "add", "-A");
    await git(unpushed, "commit", "-q", "-m", "c");
    expect((await git(unpushed, "status", "--porcelain")).trim()).toBe("");
    const bare = r.folder("bare", 40, "MOX-2");
    await git(bare, "init", "-q", "--bare", "inner.git");
    const work = join(r.root, "work");
    await git(r.root, "init", "-q", work);
    writeFileSync(join(work, "a.txt"), "a");
    await git(work, "add", "-A");
    await git(work, "commit", "-q", "-m", "c");
    await git(work, "push", "-q", join(bare, "inner.git"), "HEAD:refs/heads/main");
    await r.run(["--apply"]);
    for (const n of ["linked", "dirty", "unpushed", "bare"]) {
      expect(existsSync(join(r.coord, n))).toBe(true);
    }
    expect(existsSync(join(outside, "keep.txt"))).toBe(true);
  });

  test("each trigger works on its own: a gone owner when fresh, a passed limit with a live owner", async () => {
    const r = rig();
    r.folder("fresh-gone", 0, "MOX-2", "max_age_s=99999999\n");
    r.folder("old-live", 40, "MOX-1", `max_age_s=${30 * DAY}\n`);
    await r.run(["--apply"]);
    expect(existsSync(join(r.coord, "fresh-gone"))).toBe(false);
    expect(existsSync(join(r.coord, "old-live"))).toBe(false);
  });

  test("low disk space alone removes no unmarked folder", async () => {
    const r = rig();
    r.folder("unmarked", 0);
    await r.run(["--apply"], 100 * 10 ** 9);
    expect(existsSync(join(r.coord, "unmarked"))).toBe(true);
    await r.run(["--apply"], 5 * 10 ** 8);
    expect(existsSync(join(r.coord, "unmarked"))).toBe(true);
  });
});
