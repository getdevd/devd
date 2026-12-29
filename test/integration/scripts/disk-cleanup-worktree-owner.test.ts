/**
 * scripts/disk-cleanup.sh worktree sweep with a fake process table: a process of another user
 * with an unreadable directory does not keep a worktree, and the image worktrees under
 * queue-repos are swept like the others.
 */
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv, tool, withPath } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SCRIPT = join(REPO_ROOT, "scripts/disk-cleanup.sh");
const NOW = Date.UTC(2026, 10, 20, 12, 0, 0) / 1000;
const DAY = 24 * 3600;
const ME = process.getuid?.() ?? 0;

const DOCKER_STUB = '#!/bin/bash\n[ "$1" = ps ]\n';

const git = (cwd: string, ...args: string[]) =>
  exec({
    cmd: tool("git"),
    args: ["-C", cwd, ...args],
    purpose: "test: build a worktree fixture",
    // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
    timeoutMs: 5_000,
    env: childEnv(cwd, {
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    }),
  });

async function fixture(repoRel: string) {
  const root = tempDir();
  const home = join(root, "home");
  const bin = join(root, "bin");
  const proc = join(root, "proc");
  const tmproot = join(root, "tmproot");
  for (const d of [home, bin, proc, tmproot]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, "docker"), DOCKER_STUB);
  chmodSync(join(bin, "docker"), 0o755);
  const repo = join(home, repoRel);
  mkdirSync(repo, { recursive: true });
  const devd = join(home, ".devd");
  mkdirSync(devd, { recursive: true });
  writeFileSync(
    join(devd, "config.json"),
    JSON.stringify({ hq: {}, projects: { fixture: { repo } } }),
  );
  const open = join(devd, "open-cards.txt");
  writeFileSync(open, "");
  utimesSync(open, NOW, NOW);
  await git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "a\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-q", "-m", "init");
  let next = 1;
  const make = async (name: string, ageDays = 10) => {
    const path = join(repo, ".devd/worktrees", name);
    mkdirSync(join(repo, ".devd/worktrees"), { recursive: true });
    await git(
      repo,
      "worktree",
      "add",
      "-q",
      "-b",
      ageDays === 0 ? name : `devd/MOX-${next++}`,
      path,
    );
    const t = new Date((NOW - ageDays * DAY) * 1000);
    utimesSync(path, t, t);
    return path;
  };
  // A root service: another user, its directory cannot be read.
  mkdirSync(join(proc, "50"));
  writeFileSync(
    join(proc, "50/status"),
    `Name:\tsvc\nState:\tS (sleeping)\nUid:\t${ME + 1}\t${ME + 1}\n`,
  );
  writeFileSync(join(proc, "50/cmdline"), "/usr/sbin/svc\0");
  const run = async (apply: boolean) => {
    const res = await exec({
      cmd: "bash",
      args: [SCRIPT, ...(apply ? ["--apply"] : [])],
      purpose: "test: run the disk cleanup",
      // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
      timeoutMs: 10_000,
      env: childEnv(home, {
        HOME: home,
        PATH: withPath(bin),
        DEVD_CLEANUP_NOW: String(NOW),
        DEVD_CLEANUP_PROC: proc,
        DEVD_CLEANUP_TMPROOT: tmproot,
      }),
    });
    return { code: res.exitCode ?? -1, out: `${res.stdout}\n${res.stderr}` };
  };
  return { home, repo, proc, make, run };
}

describe("scripts/disk-cleanup.sh worktree owner", () => {
  test("a process of another user with an unreadable directory does not keep an old worktree", async () => {
    const f = await fixture("proj");
    const stale = await f.make("stale");
    const res = await f.run(true);
    expect(res.code).toBe(0);
    expect(existsSync(stale)).toBe(false);
  });

  test("a Codex checkout with private staging stays even when the card is closed", async () => {
    const f = await fixture("proj");
    const codex = await f.make("codex");
    const stale = await f.make("stale");
    const admin = await git(codex, "rev-parse", "--absolute-git-dir");
    expect(admin.exitCode).toBe(0);
    writeFileSync(join(admin.stdout.trim(), "devd-codex-staging"), "");
    const res = await f.run(true);
    expect(res.code).toBe(0);
    expect(existsSync(codex)).toBe(true);
    expect(existsSync(stale)).toBe(false);
    expect(res.out).toContain(`keep worktree ${codex}: Codex staging requires coordinator cleanup`);
  });

  test("a readable process, a dirty and an unowned worktree stay", async () => {
    const f = await fixture("proj");
    const live = await f.make("live");
    const dirty = await f.make("dirty");
    const fresh = await f.make("fresh", 0);
    writeFileSync(join(dirty, "work.txt"), "unsaved\n");
    const t = new Date((NOW - 10 * DAY) * 1000);
    utimesSync(dirty, t, t);
    mkdirSync(join(f.proc, "51"));
    symlinkSync(join(live, "."), join(f.proc, "51/cwd"));
    const res = await f.run(true);
    expect(res.code).toBe(0);
    for (const kept of [live, dirty, fresh]) expect(existsSync(kept)).toBe(true);
    expect(res.out).toContain(`keep worktree ${live}: in use`);
    expect(res.out).toContain(`keep worktree ${dirty}: dirty`);
    expect(res.out).toContain(`keep worktree ${fresh}: ownership_unknown`);
  });

  test("a worktree under queue-repos is swept, and one with a live process stays", async () => {
    const f = await fixture("queue-repos/image");
    const stale = await f.make("stale");
    const live = await f.make("live");
    mkdirSync(join(f.proc, "52"));
    symlinkSync(join(live, "."), join(f.proc, "52/cwd"));
    const res = await f.run(true);
    expect(res.code).toBe(0);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(live)).toBe(true);
  });

  test("without --apply the removal is printed and the exit status is 0", async () => {
    const f = await fixture("queue-repos/image");
    const stale = await f.make("old-card");
    const res = await f.run(false);
    expect(res.code).toBe(0);
    expect(res.out).toContain(`would run: git -C ${f.repo} worktree remove ${stale}`);
    expect(existsSync(stale)).toBe(true);
  });
});
