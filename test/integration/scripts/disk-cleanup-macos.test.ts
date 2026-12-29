/**
 * On macOS the disk cleanup walks no protected folder of the home folder: no system call and no
 * argument of du, ls, find or stat names one. On Linux the walk is as before.
 */
import { describe, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DAY, makeRig, NOW } from "../../helpers/cleanup-rig.ts";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv, tool, withPath } from "../../helpers/env.ts";

const PROTECTED = [
  "Library",
  "Desktop",
  "Documents",
  "Downloads",
  "Movies",
  "Music",
  "Pictures",
  "Public",
];
const NAMES = PROTECTED.join("|");
// The test limit must be above the strace child's kill limit, so load never ends the test first.
// hygiene-allow real-deadline: a limit above the child's kill limit; it never fires, so it does not decide the result.
const TEST_LIMIT_MS = 90000;
const strace = existsSync("/usr/bin/strace");

/** Builds the fixture, runs the job under strace with logging wrappers; returns both logs. */
async function traced(os: "Darwin" | "Linux") {
  const r = await makeRig();
  const home = join(r.root, "home");
  for (const p of PROTECTED) mkdirSync(join(home, p, "sub"), { recursive: true });
  mkdirSync(join(home, "Library/Mail"), { recursive: true });
  mkdirSync(join(home, "Pictures/Photos Library.photoslibrary"), { recursive: true });
  mkdirSync(join(home, "work"), { recursive: true });
  writeFileSync(join(home, "work/f"), "x");
  const idle = NOW - 15 * DAY;
  utimesSync(join(home, "work"), idle, idle);
  utimesSync(join(home, "work/f"), idle, idle);
  const wrap = join(r.root, "wrap");
  mkdirSync(wrap);
  const args = join(r.root, "args.log");
  writeFileSync(join(wrap, "uname"), `#!/bin/sh\necho ${os}\n`, { mode: 0o755 });
  for (const t of ["du", "ls", "find", "stat"]) {
    writeFileSync(
      join(wrap, t),
      `#!/bin/sh\necho "${t} $*" >>"${args}"\nexec "$(PATH=/usr/bin:/bin command -v ${t})" "$@"\n`,
      { mode: 0o755 },
    );
  }
  const trace = join(r.root, "strace.txt");
  const child = await exec({
    cmd: "/usr/bin/strace",
    args: [
      "-f",
      "-o",
      trace,
      "-e",
      "trace=%file,getdents64",
      tool("bash"),
      join(REPO_ROOT, "scripts/disk-cleanup.sh"),
      "--apply",
    ],
    purpose: "test: run the disk cleanup under strace",
    // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
    timeoutMs: 60000,
    env: childEnv(home, {
      HOME: home,
      DEVD_CLEANUP_NOW: String(NOW),
      PATH: withPath(`${wrap}:${r.bin}`),
      DEVD_CLEANUP_PROC: join(r.root, "proc"),
      DEVD_CLEANUP_TMPROOT: join(r.root, "tmproot"),
      DEVD_CLEANUP_FREE_BYTES: String(10 ** 15),
    }),
  });
  // The child must end by itself: a killed child cannot pass.
  const report = process.env.DEVD_DISK_CLEANUP_CHILD_REPORT;
  if (report)
    appendFileSync(report, `child os=${os} exit=${child.exitCode} timedOut=${child.timedOut}\n`);
  expect(child.timedOut).toBe(false);
  expect(child.exitCode).toBe(0);
  const read = (f: string) => (existsSync(f) ? readFileSync(f, "utf8") : "");
  return { home, trace: read(trace), args: read(args) };
}

describe.skipIf(!strace)("scripts/disk-cleanup.sh protected folders", () => {
  test(
    "on macOS no call names a protected folder and work is measured",
    async () => {
      const t = await traced("Darwin");
      expect(t.trace).not.toMatch(new RegExp(`${t.home}/(${NAMES})`));
      expect(t.args).not.toMatch(new RegExp(`(^|[ /])(${NAMES})( |/|$)`, "m"));
      expect(t.args).toMatch(new RegExp(`^du .*${t.home}/work( |$)`, "m"));
    },
    TEST_LIMIT_MS,
  );

  test(
    "on Linux the walk still holds Library",
    async () => {
      const t = await traced("Linux");
      expect(t.args).toContain(`${t.home}/Library`);
    },
    TEST_LIMIT_MS,
  );
});
