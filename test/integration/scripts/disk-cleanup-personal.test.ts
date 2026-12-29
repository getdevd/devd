/**
 * scripts/disk-cleanup.sh on a personal machine: without `DEVD_CLEANUP_SCOPE=machine` a run with
 * --apply calls no docker command that removes something, keeps the system tmp folder and the
 * Claude conversations of the user, and still cleans what devd made below ~/.devd. With the scope
 * the same run cleans all of it.
 */
import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DAY, makeRig, NOW, type Rig } from "../../helpers/cleanup-rig.ts";

const REMOVES = /\b(prune|rm|rmi|remove)\b/;

/** A docker stand-in that says the daemon runs and writes each call to `<state>/docker-calls`. */
function dockerStandIn(r: Rig): string {
  const file = join(r.state, "docker-calls");
  writeFileSync(join(r.bin, "docker"), `#!/bin/sh\necho "$*" >>"${file}"\nexit 0\n`, {
    mode: 0o755,
  });
  return file;
}

const age = (path: string, seconds: number) => {
  const t = NOW - seconds;
  utimesSync(path, t, t);
};

async function setup() {
  const r = await makeRig({ worker: false });
  const calls = dockerStandIn(r);
  const projects = join(r.home, ".claude/projects");
  const archive = join(r.root, "archive");
  mkdirSync(archive, { recursive: true });
  const folder = (name: string) => {
    const dir = join(projects, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "s.jsonl"), "{}\n");
    age(join(dir, "s.jsonl"), 30 * DAY);
    age(dir, 30 * DAY);
    return dir;
  };
  const user = folder("-home-u-work-myapp");
  const lookalike = folder("-home-u-work-notes--devd-ideas");
  const lookalike2 = folder("-home-u-work-notes--devd-worktrees-ideas");
  const worktree = folder(`${r.repo.replace(/[^A-Za-z0-9]/g, "-")}--devd-worktrees-card-1`);
  const tmpOld = join(r.root, "tmproot/old-cache");
  mkdirSync(tmpOld, { recursive: true });
  writeFileSync(join(tmpOld, "data.bin"), "x".repeat(4096));
  age(tmpOld, 30 * DAY);
  const { devdTemp, TEMP_MARKER } = await import("../../../src/core/devd-temp.ts");
  const temp = devdTemp("review", "pid-4242", { env: { HOME: r.home } });
  writeFileSync(join(temp, "data"), "x".repeat(2000));
  const marker = join(temp, TEMP_MARKER);
  writeFileSync(
    marker,
    readFileSync(marker, "utf8").replace(/created=\d+/, `created=${NOW - 30 * DAY}`),
  );
  const env = {
    DEVD_CLEANUP_CLAUDE_PROJECTS: projects,
    DEVD_CLEANUP_TRANSCRIPT_ARCHIVE: archive,
    DEVD_CLEANUP_RETENTION_DAYS: "1",
    DEVD_CLEANUP_TRANSCRIPT_ARCHIVE_DAYS: "14",
  };
  const dockerCalls = () =>
    existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter(Boolean) : [];
  return { r, user, lookalike, lookalike2, worktree, tmpOld, temp, env, dockerCalls, archive };
}

describe("scripts/disk-cleanup.sh scope", () => {
  test("no scope: only what devd made goes, and docker removes nothing", async () => {
    const s = await setup();
    const res = await s.r.run({ ...s.env, DEVD_CLEANUP_SCOPE: "" });
    expect(res.code).toBe(0);
    expect(s.dockerCalls().filter((c) => REMOVES.test(c))).toEqual([]);
    expect(existsSync(s.user)).toBe(true);
    expect(existsSync(s.lookalike)).toBe(true);
    expect(existsSync(s.lookalike2)).toBe(true);
    expect(existsSync(s.tmpOld)).toBe(true);
    expect(existsSync(s.worktree)).toBe(false);
    expect(
      readdirSync(s.archive).filter((n) => n.includes("--devd-worktrees-card-1")),
    ).toHaveLength(1);
    expect(existsSync(s.temp)).toBe(false);
    const log = s.r.log();
    expect(log).toMatch(/category=docker .*skipped=personal-machine/);
    expect(log).toMatch(/category=tmp .*skipped=personal-machine/);
    expect(log).toMatch(/category=transcripts .*skipped=personal-machine/);
  });

  test("scope machine: both conversation folders, the old tmp entry and docker go", async () => {
    const s = await setup();
    const res = await s.r.run({ ...s.env, DEVD_CLEANUP_SCOPE: "machine" });
    expect(res.code).toBe(0);
    expect(existsSync(s.user)).toBe(false);
    expect(existsSync(s.lookalike)).toBe(false);
    expect(existsSync(s.lookalike2)).toBe(false);
    expect(existsSync(s.worktree)).toBe(false);
    expect(readdirSync(s.archive)).toHaveLength(4);
    expect(existsSync(s.tmpOld)).toBe(false);
    expect(existsSync(s.temp)).toBe(false);
    expect(s.dockerCalls().some((c) => REMOVES.test(c))).toBe(true);
    expect(s.r.log()).not.toContain("skipped=personal-machine");
  });
});
