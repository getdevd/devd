/**
 * scripts/disk-cleanup.sh in_use(): a process of this user whose cwd cannot be read holds a
 * worktree, except the known helpers that blind_proc() also skips: `(sd-pam)` under systemd
 * and `tailscaled be-child`.
 */
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv, tool, withPath } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SCRIPT = join(REPO_ROOT, "scripts/disk-cleanup.sh");
const ME = process.getuid?.() ?? 0;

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

type Stub = { comm: string; cmdline: string; parent?: string };

/** A worker home with one merged, clean worktree of a closed card and one unreadable process. */
async function removable(stub: Stub) {
  const root = tempDir();
  const home = join(root, "home");
  const bin = join(root, "bin");
  const proc = join(root, "proc");
  const tmproot = join(root, "tmproot");
  for (const d of [home, bin, proc, tmproot, join(home, ".devd")])
    mkdirSync(d, { recursive: true });
  writeFileSync(join(home, ".devd/config.json"), '{"hq":{}}');
  writeFileSync(join(bin, "docker"), '#!/bin/bash\n[ "$1" = ps ]\n');
  chmodSync(join(bin, "docker"), 0o755);
  const open = join(root, "open.txt");
  writeFileSync(open, "");
  const repo = join(home, "queue-repos/r1");
  mkdirSync(join(repo, ".devd"), { recursive: true });
  writeFileSync(join(repo, ".devd/config.json"), "{}");
  await git(repo, "init", "-q", "-b", "main");
  await git(repo, "add", ".");
  await git(repo, "commit", "-q", "-m", "init");
  const wt = join(repo, ".devd/worktrees/MOX-1");
  await git(repo, "worktree", "add", "-q", "-b", "devd/MOX-1", wt);
  const old = new Date(Date.UTC(2020, 0, 1));
  utimesSync(wt, old, old);
  let ppid = 1;
  if (stub.parent) {
    mkdirSync(join(proc, "100"));
    writeFileSync(join(proc, "100/comm"), `${stub.parent}\n`);
    writeFileSync(join(proc, "100/status"), `State:\tS (sleeping)\nUid:\t${ME + 1}\t${ME + 1}\n`);
    symlinkSync("/", join(proc, "100/cwd"));
    ppid = 100;
  }
  mkdirSync(join(proc, "200"));
  writeFileSync(join(proc, "200/comm"), `${stub.comm}\n`);
  writeFileSync(join(proc, "200/cmdline"), `${stub.cmdline}\0`);
  writeFileSync(
    join(proc, "200/status"),
    `State:\tS (sleeping)\nUid:\t${ME}\t${ME}\nPPid:\t${ppid}\n`,
  );
  const res = await exec({
    cmd: "bash",
    args: [SCRIPT, "--apply"],
    purpose: "test: run the disk cleanup",
    // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
    timeoutMs: 10_000,
    env: childEnv(home, {
      HOME: home,
      PATH: withPath(bin),
      DEVD_CLEANUP_PROC: proc,
      DEVD_CLEANUP_TMPROOT: tmproot,
      DEVD_CLEANUP_OPEN_FILE: open,
    }),
  });
  return { wt, out: `${res.stdout}\n${res.stderr}` };
}

describe("scripts/disk-cleanup.sh unreadable-cwd helpers", () => {
  test("(sd-pam) under systemd does not hold a worktree", async () => {
    const r = await removable({ comm: "(sd-pam)", cmdline: "(sd-pam)", parent: "systemd" });
    expect(r.out).not.toContain("reason=in\\ use");
    expect(existsSync(r.wt)).toBe(false);
  });

  test("tailscaled be-child does not hold a worktree", async () => {
    const r = await removable({ comm: "tailscaled", cmdline: "tailscaled be-child" });
    expect(r.out).not.toContain("reason=in\\ use");
    expect(existsSync(r.wt)).toBe(false);
  });

  test("an sshd session child does not hold a worktree", async () => {
    const r = await removable({ comm: "sshd", cmdline: "sshd: me@notty" });
    expect(r.out).not.toContain("reason=in\\ use");
    expect(existsSync(r.wt)).toBe(false);
  });

  test("any other unreadable process still holds a worktree", async () => {
    for (const stub of [
      { comm: "mystery", cmdline: "mystery" },
      { comm: "(sd-pam)", cmdline: "(sd-pam)", parent: "bash" },
      { comm: "tailscaled", cmdline: "tailscaled --state x" },
      { comm: "sshd", cmdline: "/usr/sbin/sshd -D" },
    ]) {
      const r = await removable(stub);
      expect(r.out).toContain("reason=in\\ use");
      expect(existsSync(r.wt)).toBe(true);
    }
  });
});
