/**
 * scripts/disk-cleanup.sh rules that follow the card list, the free space and git state: a
 * worktree of a Done or canceled card goes, an unused image goes when free space is under the
 * floor, a clone with unpushed commits stays and is reported once, and old test caches in the
 * system tmp folder go. The tests use a fake process table, a fake docker and a fake devd.
 */
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { MemoryLogger } from "../../../src/core/log.ts";
import { DEVD_OWN_PATHS, makeCardWorktree, markArgs } from "../../../src/sessions/worktree.ts";
import * as cleanupRig from "../../helpers/cleanup-rig.ts";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv, tool, withPath } from "../../helpers/env.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SCRIPT = join(REPO_ROOT, "scripts/disk-cleanup.sh");
const NOW = Date.UTC(2026, 10, 20, 12, 0, 0) / 1000;
const DAY = 24 * 3600;
const ME = process.getuid?.() ?? 0;

/** Images are "<id> <age in hours> <used by a container: 1 or 0>"; a prune with no age filter removes every unused one. */
const DOCKER_STUB = `#!/bin/bash
S="$DOCKER_STUB"
case "$1" in
  info) exit 0 ;;
  image)
    if [ "$2 $3" = "prune -af" ]; then
      n="\${5#until=}"; n="\${n%h}"; n="\${n:-0}"
      while read -r id age used; do
        if [ "$used" = 0 ] && [ "$age" -ge "$n" ]; then echo "$id" >>"$S/removed_images"; else echo "$id $age $used" >>"$S/images.new"; fi
      done <"$S/images"
      mv "$S/images.new" "$S/images" 2>/dev/null || : >"$S/images"
    fi ;;
  ps) ;;
  inspect) ;;
  volume) ;;
  system) ;;
  *) ;;
esac
exit 0
`;

const git = (cwd: string, ...args: string[]) =>
  exec({
    cmd: tool("git"),
    args: ["-C", cwd, ...args],
    purpose: "test: build a repository fixture",
    // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
    timeoutMs: 5_000,
    env: childEnv(cwd, {
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    }),
  });

function rig(open: string[]) {
  const root = tempDir();
  const home = join(root, "home");
  const bin = join(root, "bin");
  const proc = join(root, "proc");
  const tmproot = join(root, "tmproot");
  const state = join(root, "state");
  for (const d of [home, bin, proc, tmproot, state]) mkdirSync(d, { recursive: true });
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(
    join(home, ".devd/config.json"),
    JSON.stringify({ projects: { p1: { repo: join(home, "proj") } } }),
  );
  writeFileSync(join(bin, "docker"), DOCKER_STUB, { mode: 0o755 });
  writeFileSync(
    join(bin, "devd"),
    `#!/bin/sh
if [ "$*" = "card list --json --project p1" ]; then echo '${JSON.stringify(open.map((id) => ({ id })))}'; exit 0; fi
if [ "$1" = tell ]; then echo "$*" >>"${state}/tells"; exit 0; fi
exit 2
`,
    { mode: 0o755 },
  );
  chmodSync(join(bin, "devd"), 0o755);
  writeFileSync(join(state, "images"), "");
  // A root service keeps the fake process table non-empty.
  mkdirSync(join(proc, "50"));
  writeFileSync(
    join(proc, "50/status"),
    `Name:\tsvc\nState:\tS (sleeping)\nUid:\t${ME + 1}\t${ME + 1}\n`,
  );
  writeFileSync(join(proc, "50/cmdline"), "/usr/sbin/svc\0");
  const run = async (apply: boolean, env: Record<string, string> = {}) => {
    const res = await exec({
      cmd: "bash",
      args: [SCRIPT, ...(apply ? ["--apply"] : [])],
      purpose: "test: run the disk cleanup",
      // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
      timeoutMs: 10_000,
      env: childEnv(home, {
        HOME: home,
        DEVD_CLEANUP_CONFIG: join(home, ".devd/config.json"),
        PATH: withPath(bin),
        DOCKER_STUB: state,
        DEVD_CLEANUP_NOW: String(NOW),
        DEVD_CLEANUP_PROC: proc,
        DEVD_CLEANUP_TMPROOT: tmproot,
        DEVD_CLEANUP_FREE_BYTES: String(10 ** 15),
        DEVD_CLEANUP_FLOOR_BYTES: String(10 ** 9),
        DEVD_CLEANUP_SCOPE: "machine",
        ...env,
      }),
    });
    return { code: res.exitCode ?? -1, out: `${res.stdout}\n${res.stderr}` };
  };
  const lines = (f: string) =>
    existsSync(join(state, f))
      ? readFileSync(join(state, f), "utf8")
          .split("\n")
          .filter((l) => l !== "")
      : [];
  return { home, proc, tmproot, state, run, lines };
}

/** Makes the repository on first use and adds one worktree named `name`; returns its path. */
async function repoWithWorktree(home: string, name: string): Promise<string> {
  const repo = join(home, "proj");
  if (!existsSync(repo)) {
    mkdirSync(repo, { recursive: true });
    await git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "a.txt"), "a\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-q", "-m", "init");
  }
  const path = join(repo, ".devd/worktrees", name);
  mkdirSync(join(repo, ".devd/worktrees"), { recursive: true });
  await git(repo, "worktree", "add", "-q", "-b", `devd/${name}`, path);
  return path;
}

describe("scripts/disk-cleanup.sh worktrees of closed cards", () => {
  test("a Done card's worktree is listed by a dry run, kept, then removed with --apply", async () => {
    const r = rig(["MOX-1"]);
    const done = await repoWithWorktree(r.home, "MOX-9");
    const dry = await r.run(false);
    expect(dry.out).toContain(`would remove: ${done}`);
    expect(existsSync(done)).toBe(true);
    const res = await r.run(true);
    expect(res.code).toBe(0);
    expect(existsSync(done)).toBe(false);
  });

  test("a canceled card's worktree goes the same way", async () => {
    // The open list holds another card, so it was read: a card absent from it is closed.
    const r = rig(["MOX-1"]);
    const canceled = await repoWithWorktree(r.home, "MOX-8");
    expect((await r.run(false)).out).toContain(`would remove: ${canceled}`);
    await r.run(true);
    expect(existsSync(canceled)).toBe(false);
  });

  test("an old clean worktree of a running card stays", async () => {
    const r = rig(["MOX-1"]);
    const running = await repoWithWorktree(r.home, "MOX-1");
    const old = new Date((NOW - 30 * DAY) * 1000);
    utimesSync(running, old, old);
    await r.run(true);
    expect(existsSync(running)).toBe(true);
  });

  test("a running card's worktree, and a closed card's worktree with a live session, stay", async () => {
    const r = rig(["MOX-1"]);
    const running = await repoWithWorktree(r.home, "MOX-1");
    const closedLive = await repoWithWorktree(r.home, "MOX-7");
    mkdirSync(join(r.proc, "51"));
    symlinkSync(join(closedLive, "."), join(r.proc, "51/cwd"));
    const res = await r.run(true);
    expect(res.code).toBe(0);
    expect(existsSync(running)).toBe(true);
    expect(existsSync(closedLive)).toBe(true);
  });
});

describe("scripts/disk-cleanup.sh images under the free-space floor", () => {
  const images = "unused_new 1 0\nused_new 1 1\nunused_old 100 0\n";
  const removed = async (
    env: Record<string, string>,
    extra?: (r: ReturnType<typeof rig>) => void,
  ) => {
    const r = rig([]);
    writeFileSync(join(r.state, "images"), images);
    extra?.(r);
    await r.run(true, env);
    return r.lines("removed_images");
  };

  test("under the floor an unused young image goes and a used one stays", async () => {
    expect(await removed({ DEVD_CLEANUP_FREE_BYTES: "1000" })).toEqual([
      "unused_new",
      "unused_old",
    ]);
  });

  test("above the floor a young unused image stays; one over 24 hours old goes by age", async () => {
    expect(await removed({})).toEqual(["unused_old"]);
  });

  test("under the floor with a live build, no unused image goes", async () => {
    const got = await removed({ DEVD_CLEANUP_FREE_BYTES: "1000" }, (r) => {
      mkdirSync(join(r.proc, "60"));
      writeFileSync(join(r.proc, "60/cmdline"), "docker\0buildx\0build\0-t\0x\0.\0");
    });
    expect(got).toEqual([]);
  });
});

describe("scripts/disk-cleanup.sh idle build daemon", () => {
  test("an idle buildkitd does not stop the low-space prune", async () => {
    const r = rig([]);
    writeFileSync(join(r.state, "images"), "unused_new 1 0\n");
    mkdirSync(join(r.proc, "62"));
    writeFileSync(
      join(r.proc, "62/cmdline"),
      "buildkitd\0--addr\0unix:///run/buildkit/buildkitd.sock\0",
    );
    await r.run(true, { DEVD_CLEANUP_FREE_BYTES: "1000" });
    expect(r.lines("removed_images")).toEqual(["unused_new"]);
  });
});

describe("scripts/disk-cleanup.sh stray clones", () => {
  test("a clone with an unpushed commit stays and nothing is sent across three runs", async () => {
    const r = rig(["MOX-1"]);
    const clone = join(r.home, "scratch-clone");
    mkdirSync(clone, { recursive: true });
    await git(clone, "init", "-q", "-b", "main");
    writeFileSync(join(clone, "a.txt"), "a\n");
    await git(clone, "add", ".");
    await git(clone, "commit", "-q", "-m", "local only");
    const old = new Date((NOW - 30 * DAY) * 1000);
    utimesSync(clone, old, old);
    for (let i = 0; i < 3; i++) expect((await r.run(true)).code).toBe(0);
    expect(existsSync(join(clone, "a.txt"))).toBe(true);
    expect(r.lines("tells")).toEqual([]);
  });
});

describe("scripts/disk-cleanup.sh detached clones", () => {
  test("a clone whose only unpushed commit is on a detached HEAD stays", async () => {
    const r = rig(["MOX-1"]);
    const clone = join(r.home, "ci-clone");
    mkdirSync(clone, { recursive: true });
    await git(clone, "init", "-q", "-b", "main");
    writeFileSync(join(clone, "a.txt"), "a\n");
    await git(clone, "add", ".");
    await git(clone, "commit", "-q", "-m", "one");
    await git(clone, "checkout", "-q", "--detach");
    await git(clone, "commit", "-q", "--allow-empty", "-m", "detached");
    await git(clone, "branch", "-q", "-D", "main");
    expect((await r.run(true)).code).toBe(0);
    expect(r.lines("tells")).toEqual([]);
    expect(existsSync(clone)).toBe(true);
  });
});

test("keeps an open card worktree when its directory no longer names the card", async () => {
  const r = rig(["MOX-1"]);
  const path = await repoWithWorktree(r.home, "MOX-1");
  const repo = join(r.home, "proj");
  const renamed = join(repo, ".devd/worktrees/resumable");
  await git(repo, "worktree", "move", path, renamed);
  const old = new Date((NOW - 7 * DAY) * 1000);
  utimesSync(renamed, old, old);
  expect((await r.run(true)).out).toContain("its card is open");
  expect(existsSync(renamed)).toBe(true);
});

describe("scripts/disk-cleanup.sh test caches in the tmp folder", () => {
  test("old pytest and generic temp expire while young and active paths stay", async () => {
    const r = rig(["MOX-1"]);
    const make = (name: string, ageDays: number) => {
      const p = join(r.tmproot, name);
      mkdirSync(p);
      writeFileSync(join(p, "f"), "x");
      const t = new Date((NOW - ageDays * DAY) * 1000);
      utimesSync(join(p, "f"), t, t);
      utimesSync(p, t, t);
      return p;
    };
    const oldPytest = make("pytest-of-ubuntu", 3);
    const oldTmp = make("tmp.AbCd12", 3);
    const young = make("tmp.young1", 0);
    const held = make("pytest-of-held", 3);
    mkdirSync(join(r.proc, "61"));
    symlinkSync(join(held, "."), join(r.proc, "61/cwd"));
    const res = await r.run(true);
    expect(res.code).toBe(0);
    expect(existsSync(oldPytest)).toBe(false);
    expect(existsSync(oldTmp)).toBe(false);
    expect(res.out).not.toContain("ownership_unknown");
    expect(existsSync(young)).toBe(true);
    expect(existsSync(held)).toBe(true);
  });
});

describe("scripts/disk-cleanup.sh worktrees that devd made", () => {
  const OWN_FILES = [
    "junit.xml",
    "setup-done",
    "gate-admission.tsv",
    "handoff.md",
    "clean-rebase.json",
    "card-proposed.md",
  ];
  const deps = (() => {
    const clock = new SupervisedClock(0);
    return { clock, logger: new MemoryLogger(clock) };
  })();
  const writeOwn = (path: string) => {
    mkdirSync(join(path, ".devd"), { recursive: true });
    for (const f of OWN_FILES) writeFileSync(join(path, ".devd", f), "x\n");
  };
  const made = async (r: cleanupRig.Rig, key: string) => {
    const res = await makeCardWorktree(r.repo, key, deps);
    if (!res.ok) throw new Error(res.error);
    return res.value.path;
  };
  const status = (path: string) => cleanupRig.git(path, ["status", "--porcelain"]);

  test("devd's own files are not dirt, other files still are, a live process or a mount still holds", async () => {
    const key = "lower-workspace_MOX-3323";
    const r = await cleanupRig.makeRig({ landed: [[key, cleanupRig.NOW - 3600]] });
    r.writeLanded([
      [key, cleanupRig.NOW - 3600],
      ["lower-workspace_MOX-3324", cleanupRig.NOW - 3600],
      ["lower-workspace_MOX-3325", cleanupRig.NOW - 3600],
      ["lower-workspace_MOX-3326", cleanupRig.NOW - 3600],
    ]);
    const clean = await made(r, key);
    const dirty = await made(r, "lower-workspace_MOX-3324");
    const busy = await made(r, "lower-workspace_MOX-3325");
    const mounted = await made(r, "lower-workspace_MOX-3326");
    for (const p of [clean, dirty, busy, mounted]) writeOwn(p);
    writeFileSync(join(dirty, "notes.txt"), "mine\n");
    expect(await status(clean)).toBe("");
    r.fakeProc(70, { cwd: busy });
    writeFileSync(
      join(r.bin, "docker"),
      `#!/bin/sh
case "$1" in ps) echo c1 ;; inspect) echo "${mounted}" ;; *) exit 0 ;; esac
`,
      { mode: 0o755 },
    );
    const res = await r.run();
    expect(res.code).toBe(0);
    expect(r.decision(clean)).toContain("decision=removed");
    expect(existsSync(clean)).toBe(false);
    expect(r.decision(dirty)).toContain("decision=hold");
    expect(r.decision(dirty)).toContain("reason=dirty");
    expect(existsSync(dirty)).toBe(true);
    expect(r.decision(busy)).toContain("reason=in\\ use");
    expect(existsSync(busy)).toBe(true);
    expect(r.decision(mounted)).toContain("decision=hold");
    expect(existsSync(mounted)).toBe(true);
  });

  test("a worktree made before the exclude gets it from the cleanup, then goes", async () => {
    const key = "lower-workspace_MOX-3330";
    const r = await cleanupRig.makeRig({ landed: [[key, cleanupRig.NOW - 3600]] });
    // The base way to make a worktree: a branch and a mark, no exclude.
    const legacy = r.wt(key);
    await cleanupRig.git(r.repo, ["worktree", "add", "-q", "-b", key, legacy, "main"]);
    await r.mark(legacy, key);
    writeOwn(legacy);
    expect(await status(legacy)).not.toBe("");
    const exclude = join(r.repo, ".git/info/exclude");
    expect(existsSync(exclude) ? readFileSync(exclude, "utf8") : "").not.toContain("junit.xml");
    await r.run();
    expect(readFileSync(exclude, "utf8")).toContain("/.devd/junit.xml");
    expect(r.decision(legacy)).toContain("decision=removed");
    expect(existsSync(legacy)).toBe(false);
  });

  test("a file that the user's own ignore setting hides does not make a worktree dirty, or clean", async () => {
    const key = "lower-workspace_MOX-3340";
    const r = await cleanupRig.makeRig({ landed: [[key, cleanupRig.NOW - 3600]] });
    const ignore = join(r.root, "ignore");
    writeFileSync(ignore, "*.cache\n");
    await cleanupRig.git(r.repo, ["config", "core.excludesFile", ignore]);
    const path = await made(r, key);
    writeFileSync(join(path, "build.cache"), "x\n");
    writeOwn(path);
    await r.run();
    expect(r.decision(path)).toContain("decision=removed");
  });

  test("any untracked file of .devd/ is devd's, a file outside it still holds", async () => {
    const key = "lower-workspace_MOX-3341";
    const other = "lower-workspace_MOX-3342";
    const r = await cleanupRig.makeRig({
      landed: [
        [key, cleanupRig.NOW - 3600],
        [other, cleanupRig.NOW - 3600],
      ],
    });
    r.writeLanded([
      [key, cleanupRig.NOW - 3600],
      [other, cleanupRig.NOW - 3600],
    ]);
    const clean = await made(r, key);
    mkdirSync(join(clean, ".devd"), { recursive: true });
    // A name that no list holds: devd adds new files and the cleanup keeps no list of them.
    writeFileSync(join(clean, ".devd/base-stage-report-abc-1.txt"), "x\n");
    writeFileSync(join(clean, ".devd/release.md"), "x\n");
    const dirty = await made(r, other);
    mkdirSync(join(dirty, ".devd"), { recursive: true });
    writeFileSync(join(dirty, ".devd/release.md"), "x\n");
    writeFileSync(join(dirty, "notes.txt"), "x\n");
    await r.run();
    expect(r.decision(clean)).toContain("decision=removed");
    expect(r.decision(dirty)).toContain("reason=dirty");
    expect(existsSync(dirty)).toBe(true);
  });

  test("the list in the script is the list in worktree.ts", () => {
    const script = readFileSync(SCRIPT, "utf8");
    for (const p of DEVD_OWN_PATHS) expect(script).toContain(p.includes("*") ? `'${p}'` : p);
  });

  // The owner is the exact name the branch or the mark holds, and a list must know it.
  const CASES: { name: string; branch: (k: string) => string; marked: boolean }[] = [
    { name: "legacy branch, marked", branch: (k) => `devd/${k}`, marked: true },
    { name: "legacy branch, no mark", branch: (k) => `devd/${k}`, marked: false },
    { name: "current branch, marked by markArgs", branch: (k) => k, marked: true },
    { name: "current branch, no mark", branch: (k) => k, marked: false },
  ];
  for (const c of CASES) {
    test(`owner lookup: ${c.name}`, async () => {
      const landed = "lower-workspace_MOX-3323";
      const open = "lower-workspace_MOX-3327";
      const unknown = "lower-workspace_MOX-3399";
      const r = await cleanupRig.makeRig({
        open: [open],
        landed: [[landed, cleanupRig.NOW - 3600]],
      });
      for (const key of [landed, open, unknown]) {
        const path = r.wt(key);
        await cleanupRig.git(r.repo, ["worktree", "add", "-q", "-b", c.branch(key), path, "main"]);
        if (c.marked) {
          const args = markArgs(key);
          await cleanupRig.git(path, args);
        }
      }
      await r.run();
      expect(r.decision(r.wt(landed))).toContain(`owner=${landed} `);
      expect(r.decision(r.wt(landed))).toContain("decision=removed");
      expect(existsSync(r.wt(landed))).toBe(false);
      expect(r.decision(r.wt(open))).toContain("reason=its\\ card\\ is\\ open");
      expect(existsSync(r.wt(open))).toBe(true);
      expect(r.decision(r.wt(unknown))).toContain("owner=unknown");
      expect(r.decision(r.wt(unknown))).toContain("reason=ownership_unknown");
      expect(existsSync(r.wt(unknown))).toBe(true);
    });
  }
});
