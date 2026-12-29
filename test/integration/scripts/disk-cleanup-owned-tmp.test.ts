/**
 * scripts/disk-cleanup.sh and the temp folders of devdTemp: a folder of a Done card goes (a dry
 * run lists it and keeps it), a folder of a running card goes only past its age limit, and the
 * unmarked folders names the largest ones, marks a clone with an unpushed commit and
 * deletes nothing. The tests use a fake process table and a fake devd.
 */
import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv, tool, withPath } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SCRIPT = join(REPO_ROOT, "scripts/disk-cleanup.sh");
const NOW = Date.UTC(2026, 10, 30, 12, 0, 0) / 1000;
const DAY = 24 * 3600;
const ME = process.getuid?.() ?? 0;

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
  const state = join(root, "state");
  for (const d of [home, bin, proc, state]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, "docker"), '#!/bin/bash\n[ "$1" = ps ]\n', { mode: 0o755 });
  writeFileSync(
    join(bin, "devd"),
    `#!/bin/sh
if [ "$*" = "card list --json --project p1" ]; then echo '${JSON.stringify(open.map((id) => ({ id })))}'; exit 0; fi
if [ "$1" = tell ]; then echo "$*" >>"${state}/tells"; exit 0; fi
exit 2
`,
    { mode: 0o755 },
  );
  // A root service keeps the fake process table non-empty.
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
        DEVD_CLEANUP_CONFIG: join(REPO_ROOT, "test/fixtures/disk-cleanup-config.json"),
        PATH: withPath(bin),
        DEVD_CLEANUP_NOW: String(NOW),
        DEVD_CLEANUP_PROC: proc,
        DEVD_CLEANUP_TMPROOT: join(root, "tmproot"),
        DEVD_CLEANUP_FREE_BYTES: String(10 ** 15),
      }),
    });
    return { code: res.exitCode ?? -1, out: `${res.stdout}\n${res.stderr}` };
  };
  /** A folder made by devdTemp, with its creation time moved to `ageS` seconds before NOW. */
  const made = async (kind: string, owner: string, ageS: number, maxAgeS?: number) => {
    const mod = await import("../../../src/core/devd-temp.ts").catch(() => null);
    expect(mod?.devdTemp).toBeDefined();
    const { devdTemp, TEMP_MARKER } = mod ?? {};
    if (devdTemp === undefined || TEMP_MARKER === undefined) throw new Error("no devdTemp");
    const dir = devdTemp(kind, owner, { env: { HOME: home }, ...(maxAgeS ? { maxAgeS } : {}) });
    writeFileSync(join(dir, "data"), "x".repeat(2000));
    const marker = join(dir, TEMP_MARKER);
    const text = readFileSync(marker, "utf8").replace(/created=\d+/, `created=${NOW - ageS}`);
    writeFileSync(marker, text);
    return dir;
  };
  const tells = () =>
    existsSync(join(state, "tells"))
      ? readFileSync(join(state, "tells"), "utf8")
          .split("\n")
          .filter((l) => l !== "")
      : [];
  return { home, proc, run, made, tells };
}

describe("scripts/disk-cleanup.sh owned temp folders", () => {
  test("a Done card's folder is listed by a dry run and kept, then removed with --apply", async () => {
    const r = rig(["MOX-1"]);
    const done = await r.made("review", "MOX-9", 60);
    const dry = await r.run(false);
    expect(dry.out).toContain(`would remove: ${done}`);
    expect(existsSync(done)).toBe(true);
    const res = await r.run(true);
    expect(res.code).toBe(0);
    expect(existsSync(done)).toBe(false);
  });

  test("a running card's folder younger than its limit stays; one older than the limit goes", async () => {
    const r = rig(["MOX-1"]);
    const young = await r.made("review", "MOX-1", 3600, 2 * DAY);
    const old = await r.made("review", "MOX-1", 3 * DAY, 2 * DAY);
    const other = await r.made("eval-case", "MOX-1", 3600, 600);
    const res = await r.run(true);
    expect(res.code).toBe(0);
    expect(existsSync(young)).toBe(true);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(other)).toBe(false);
  });

  test("a folder of an ended process goes; one of a live process, or in use, stays", async () => {
    const r = rig(["MOX-1"]);
    const gone = await r.made("matrix", "pid-4242", 60);
    const live = await r.made("matrix", "pid-4243", 60);
    const held = await r.made("matrix", "pid-4244", 60);
    mkdirSync(join(r.proc, "4243"));
    writeFileSync(join(r.proc, "4243/status"), `Name:\tdevd\nState:\tS (sleeping)\nUid:\t${ME}\n`);
    symlinkSync(join(held, "."), join(r.proc, "4243/cwd"));
    await r.run(true);
    expect(existsSync(gone)).toBe(false);
    expect(existsSync(live)).toBe(true);
    expect(existsSync(held)).toBe(true);
  });
});

describe("scripts/disk-cleanup.sh unmarked folders", () => {
  test("unmarked folders are neither removed nor reported to the EM", async () => {
    const r = rig(["MOX-1"]);
    const clone = join(r.home, "queue-repos", "Acmeco-Dev");
    mkdirSync(clone, { recursive: true });
    await git(clone, "init", "-q", "-b", "main");
    writeFileSync(join(clone, "a.txt"), "a".repeat(50_000));
    await git(clone, "add", ".");
    await git(clone, "commit", "-q", "-m", "local only");
    const plain = join(r.home, "sr-live");
    mkdirSync(plain, { recursive: true });
    writeFileSync(join(plain, "big"), "b".repeat(20_000));
    const owned = await r.made("review", "MOX-1", 60);
    // The report ages a folder by its own mtime, so tie it to the fixed clock, not the real one.
    for (const d of [clone, plain]) utimesSync(d, NOW - 3 * DAY, NOW - 3 * DAY);

    for (const apply of [false, true, true]) {
      const result = await r.run(apply);
      expect(result.code).toBe(0);
      expect(result.out).not.toContain("category=unowned");
    }

    // An unmarked folder is never reported to the EM and never removed (the listing is in the log).
    expect(r.tells()).toEqual([]);
    expect(existsSync(join(clone, "a.txt"))).toBe(true);
    expect(existsSync(join(plain, "big"))).toBe(true);
    expect(existsSync(owned)).toBe(true);
    expect(readdirSync(r.home)).toContain("sr-live");
  });
});
