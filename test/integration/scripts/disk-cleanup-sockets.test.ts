/**
 * scripts/disk-cleanup.sh `sockets` and `transcripts` categories: a dead `devd-*` tmux socket file
 * and an old Claude transcript folder go; a socket a server answers on, a young one, one of a
 * live session, and a transcript folder of a live session stay. The retention comes from the
 * environment the cron entry sets, as `devd machine sync` passes it.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DAY, makeRig, NOW, type Rig } from "../../helpers/cleanup-rig.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv, tool } from "../../helpers/env.ts";

const SESSION = {
  dead: "00000000-0000-4000-8000-00000000000a",
  young: "00000000-0000-4000-8000-00000000000b",
  answered: "00000000-0000-4000-8000-00000000000c",
  live: "00000000-0000-4000-8000-00000000000d",
};

const touch = (path: string, ageSeconds: number) => {
  const at = new Date((NOW - ageSeconds) * 1000);
  utimesSync(path, at, at);
};

const servers: string[] = [];
afterEach(async () => {
  for (const socket of servers.splice(0)) {
    await exec({
      cmd: tool("tmux"),
      args: ["-S", basename(socket), "kill-server"],
      purpose: "test: stop the tmux server",
      // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
      timeoutMs: 10_000,
      cwd: dirname(socket),
      env: childEnv(socket),
    });
  }
});

/** The tmux calls use the name of the socket from its folder: a full path in a deep test folder is too long to open. */

/** Starts a tmux server on `socket` and kills it hard, so the socket file stays with no server. */
async function deadSocket(socket: string) {
  await liveServer(socket);
  const res = await exec({
    cmd: tool("tmux"),
    args: ["-S", basename(socket), "display-message", "-p", "#{pid}"],
    purpose: "test: read the tmux server pid",
    // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
    timeoutMs: 10_000,
    cwd: dirname(socket),
    env: childEnv(socket),
  });
  process.kill(Number(res.stdout.trim()), "SIGKILL");
  servers.splice(servers.indexOf(socket), 1);
}

async function liveServer(socket: string) {
  const res = await exec({
    cmd: tool("tmux"),
    args: ["-S", basename(socket), "new-session", "-d", "-s", "t", "cat"],
    purpose: "test: start a tmux server",
    // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
    timeoutMs: 10_000,
    cwd: dirname(socket),
    env: childEnv(socket),
  });
  if (res.exitCode !== 0) throw new Error(res.stderr);
  servers.push(socket);
}

describe("scripts/disk-cleanup.sh sockets", () => {
  const setup = async (r: Rig) => {
    const dir = join(r.root, "tmux");
    mkdirSync(dir, { recursive: true });
    const sock = (id: string) => join(dir, `devd-${id}`);
    await deadSocket(sock(SESSION.dead));
    touch(sock(SESSION.dead), 2 * DAY);
    await deadSocket(sock(SESSION.young));
    touch(sock(SESSION.young), 3600);
    await liveServer(sock(SESSION.answered));
    touch(sock(SESSION.answered), 2 * DAY);
    await deadSocket(sock(SESSION.live));
    touch(sock(SESSION.live), 2 * DAY);
    r.fakeProc(80, { cmdline: `tmux\0-L\0devd-${SESSION.live}\0` });
    return { dir, sock, env: { DEVD_CLEANUP_TMUX_DIR: dir } };
  };

  test("only the dead, old socket of no live session goes", async () => {
    const r = await makeRig();
    const { sock, env } = await setup(r);
    const res = await r.run({ ...env, DEVD_CLEANUP_RETENTION_DAYS: "1" });
    expect(res.code).toBe(0);
    expect(existsSync(sock(SESSION.dead))).toBe(false);
    for (const id of [SESSION.young, SESSION.answered, SESSION.live])
      expect(existsSync(sock(id))).toBe(true);
    expect(r.log()).toMatch(/category=sockets freed_bytes=0 count=1 /);
    // One decision per socket with its age, the retention, the server answer and the liveness.
    const line =
      r
        .log()
        .split("\n")
        .find((l) => l.includes(`devd-${SESSION.dead}`)) ?? "";
    expect(line).toContain("decision=removed");
    expect(line).toContain(`age_s=${2 * DAY}`);
    expect(line).toContain("retention_days=1");
    expect(line).toContain("server=none");
    expect(line).toContain("live_session=no");
    expect(line).toMatch(/ generation=\d+:\d+/);
    expect(r.log()).toContain("server=answers");
  });

  test("a socket made after the run began has age 0, never a negative age", async () => {
    const r = await makeRig();
    const { sock, env } = await setup(r);
    touch(sock(SESSION.young), -300);
    await r.run({ ...env, DEVD_CLEANUP_RETENTION_DAYS: "1" });
    const line =
      r
        .log()
        .split("\n")
        .find((l) => l.includes(`devd-${SESSION.young}`)) ?? "";
    expect(line).toContain("age_s=0 ");
    expect(line).toContain("decision=hold");
    expect(existsSync(sock(SESSION.young))).toBe(true);
  });

  test("with a retention of 3 days none goes", async () => {
    const r = await makeRig();
    const { sock, env } = await setup(r);
    await r.run({ ...env, DEVD_CLEANUP_RETENTION_DAYS: "3" });
    for (const id of Object.values(SESSION)) expect(existsSync(sock(id))).toBe(true);
    expect(r.log()).toMatch(/category=sockets freed_bytes=0 count=0 /);
  });

  test("without a retention setting the category is skipped", async () => {
    const r = await makeRig();
    const { sock, env } = await setup(r);
    await r.run(env);
    expect(existsSync(sock(SESSION.dead))).toBe(true);
    expect(r.log()).toContain("category=sockets freed_bytes=0 skipped=no-retention-days");
  });
});

describe("scripts/disk-cleanup.sh transcripts", () => {
  const setup = async (r: Rig) => {
    const projects = join(r.home, ".claude/projects");
    const archive = join(r.root, "archive");
    mkdirSync(projects, { recursive: true });
    mkdirSync(archive, { recursive: true });
    const folder = (name: string, ageSeconds: number) => {
      const dir = join(projects, name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "s.jsonl"), "{}\n");
      touch(join(dir, "s.jsonl"), ageSeconds);
      touch(dir, ageSeconds);
      return dir;
    };
    const old = folder("-work-gone-old", 2 * DAY);
    const young = folder("-work-gone-young", 3600);
    const live = folder("-work-live-session", 2 * DAY);
    r.fakeProc(81, { cwd: "/work/live-session" });
    const archived = (name: string, ageSeconds: number) => {
      const file = join(archive, `${name}.tar.gz`);
      writeFileSync(file, "x");
      touch(file, ageSeconds);
      return file;
    };
    return {
      projects,
      archive,
      old,
      young,
      live,
      archived,
      env: {
        DEVD_CLEANUP_CLAUDE_PROJECTS: projects,
        DEVD_CLEANUP_TRANSCRIPT_ARCHIVE: archive,
        DEVD_CLEANUP_RETENTION_DAYS: "1",
        DEVD_CLEANUP_TRANSCRIPT_ARCHIVE_DAYS: "14",
      },
    };
  };

  test("archive: the old folder becomes one archive, the others stay; old archives go", async () => {
    const r = await makeRig();
    const t = await setup(r);
    const stale = t.archived("-work-stale", 15 * DAY);
    const fresh = t.archived("-work-fresh", 13 * DAY);
    const earlier = t.archived("-work-gone-old.1", 5 * DAY);
    const res = await r.run({ ...t.env, DEVD_CLEANUP_TRANSCRIPTS: "archive" });
    expect(res.code).toBe(0);
    expect(existsSync(t.old)).toBe(false);
    // An earlier archive of the same folder is not overwritten; the new one has its own name.
    expect(existsSync(earlier)).toBe(true);
    const made = readdirSync(t.archive).filter((n) => n.startsWith("-work-gone-old."));
    expect(made).toHaveLength(2);
    expect(existsSync(t.young)).toBe(true);
    expect(existsSync(t.live)).toBe(true);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(readdirSync(t.projects).sort()).toEqual(["-work-gone-young", "-work-live-session"]);
    expect(r.log()).toMatch(
      /category=transcripts freed_bytes=\d+ mode=archive count=1 archives_removed=1 /,
    );
  });

  test("delete: the old folder is removed and nothing is archived", async () => {
    const r = await makeRig();
    const t = await setup(r);
    await r.run({ ...t.env, DEVD_CLEANUP_TRANSCRIPTS: "delete" });
    expect(existsSync(t.old)).toBe(false);
    expect(readdirSync(t.archive)).toEqual([]);
    expect(existsSync(t.young)).toBe(true);
    expect(existsSync(t.live)).toBe(true);
    expect(r.log()).toContain("mode=delete count=1");
  });
});
