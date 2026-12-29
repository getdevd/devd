/** scripts/test-run.sh admission: the sample window on the stub clock. */
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { type Started, startedIn, stillRunning } from "../../helpers/proc.ts";
import { pollUntil, pollUntilAsync } from "../../helpers/race.ts";
import {
  caseDir,
  gate,
  hasFlockChild,
  holdLock,
  lockFile,
  lockIsFree,
  sessionChild,
  TEST_MS,
  UNIT_OK,
} from "../../helpers/test-run-fixture.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** Each script call is cut off at 20 s, so a broken stub fails the test fast. */
const RUN_MS = 20_000;
const CORES = 4;
const START_MS = 1_000_000;

/** A raw admission snapshot: the cpu line of /proc/stat with `busy` ticks of `window` ticks per core. */
const snap = (busy: number, window: number) =>
  `cpu  ${busy} 0 0 ${window * CORES - busy} 0 0 0 0 0 0\n`;

type Gate = { code: number | null; out: string; waits: number[] };

/** Runs the real script; each admission sample takes snapshots from `texts`, one for each call. */
async function admissionGate(texts: readonly string[]): Promise<Gate> {
  const dir = tempDir();
  const root = join(dir, "root");
  for (const sub of ["scripts", "lint", "test/integration", "test/unit"])
    mkdirSync(join(root, sub), { recursive: true });
  cpSync(join(REPO_ROOT, "scripts/test-run.sh"), join(root, "scripts/test-run.sh"));
  cpSync(join(REPO_ROOT, "lint/test-tiers.ts"), join(root, "lint/test-tiers.ts"));
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"));
  writeFileSync(join(root, "test/integration/manifest.json"), "[]");
  writeFileSync(join(root, "test/unit/a.test.ts"), "");
  const bun = join(dir, "stub-bun");
  writeFileSync(bun, "#!/bin/sh\nexit 0\n");
  chmodSync(bun, 0o755);

  for (const [i, t] of texts.entries()) writeFileSync(join(dir, `snap-${i + 1}`), t);
  const counter = join(dir, "n");
  const snapCmd =
    `c=$(cat "${counter}" 2>/dev/null || echo 0); c=$((c+1)); echo $c > "${counter}"; ` +
    `[ $c -gt ${texts.length} ] && c=${texts.length}; cat "${join(dir, "snap-")}$c"`;

  // The stub clock: every wait of the gate moves it and is logged.
  const clockFile = join(dir, "clock-ms");
  const waitLog = join(dir, "waits");
  writeFileSync(clockFile, `${START_MS}\n`);
  const now = join(dir, "now");
  const sleep = join(dir, "sleep");
  writeFileSync(now, `#!/bin/sh\ncat "${clockFile}"\n`);
  writeFileSync(
    sleep,
    `#!/bin/sh\necho "$1" >> "${waitLog}"\necho $(( $(cat "${clockFile}") + $1 * 1000 )) > "${clockFile}"\n`,
  );
  chmodSync(now, 0o755);
  chmodSync(sleep, 0o755);

  const home = join(dir, "home");
  mkdirSync(home);
  const ran = await exec({
    cmd: "bash",
    args: [join(root, "scripts/test-run.sh"), "test/unit/a.test.ts"],
    purpose: "test: the test gate admission with a stub clock",
    timeoutMs: RUN_MS,
    cwd: root,
    env: childEnv(home, {
      TMPDIR: dir,
      DEVD_TEST_RUN_BUN: bun,
      DEVD_TEST_RUN_CORES: String(CORES),
      DEVD_TEST_RUN_LOAD: "0.5",
      DEVD_TEST_RUN_LIMITS_CMD: "true",
      DEVD_TEST_RUN_SNAP_CMD: snapCmd,
      DEVD_VERIFY_PID: "1000",
      DEVD_TEST_RUN_ADMIT_CLOCK: now,
      DEVD_TEST_RUN_SLEEP: sleep,
    }),
  });
  const waits = existsSync(waitLog)
    ? readFileSync(waitLog, "utf8").trim().split("\n").filter(Boolean).map(Number)
    : [];
  return { code: ran.exitCode, out: ran.stdout + ran.stderr, waits };
}

describe("scripts/test-run.sh admission window", () => {
  test("low load takes a short first sample", async () => {
    const r = await admissionGate([snap(0, 0), snap(200, 200)]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("admitted on try 1");
    expect(r.waits[0]).toBe(2);
    expect(r.waits).toHaveLength(1);
  }, 30_000);

  test(
    "near the limit keeps the long window",
    async () => {
      // 1.8 busy cores of 4 in the short sample: near the limit of 2, so the window widens to 10 s.
      // The retry samples 10 s and the 5 s pause between attempts is unchanged.
      const r = await admissionGate([
        snap(0, 0),
        snap(360, 200),
        snap(1800, 1000),
        snap(0, 0),
        snap(0, 1000),
      ]);
      expect(r.waits).toEqual([2, 8]);
      expect(r.out).toContain("admitted on try 1");
      const retry = await admissionGate([
        snap(0, 0),
        snap(3600, 200),
        snap(3600, 1000),
        snap(0, 0),
        snap(0, 1000),
      ]);
      expect(retry.waits).toEqual([2, 8, 5, 10]);
      expect(retry.out).toContain("admitted on try 2");
    },
    2 * RUN_MS + 10_000,
  );
});

test.concurrent(
  "the real gate reports its flock wait as admission",
  async () => {
    const dir = caseDir();
    const marker = join(dir, "admission");
    const clockFile = join(dir, "clock-value");
    const clockCmd = join(dir, "read-clock");
    writeFileSync(clockFile, "0");
    writeFileSync(clockCmd, `#!/bin/sh\ncat "${clockFile}"\n`);
    chmodSync(clockCmd, 0o755);
    const lock = lockFile();
    const holder = await holdLock(lock, "pid=4242 card=test started=1");
    let pid = 0;
    const pending = gate({
      files: UNIT_OK,
      env: {
        DEVD_GATE_LOCK: lock,
        DEVD_TEST_ADMISSION_FILE: marker,
        DEVD_TEST_RUN_ADMIT_CLOCK: clockCmd,
      },
      started: (p) => {
        pid = p;
      },
    });
    try {
      expect(await pollUntilAsync(async () => pid > 0 && (await hasFlockChild(pid)), 20_000)).toBe(
        true,
      );
      expect(existsSync(marker)).toBe(true);
      expect(readFileSync(marker, "utf8")).toBe("waiting\n");
      writeFileSync(clockFile, "5000");
    } finally {
      await holder.stop();
      await pending;
    }
    const result = await pending;
    expect(result.code).toBe(0);
    expect(readFileSync(marker, "utf8")).toBe("done\t5000\n");
  },
  TEST_MS,
);

test.concurrent(
  "scope cancellation lets the real gate reap detached test sessions before returning",
  async () => {
    const ready = join(caseDir(), "abort-child");
    const lock = lockFile();
    const abort = new AbortController();
    let child: Started | undefined;
    const pending = gate({
      // hygiene-allow real-deadline: the test waits for cancellation, not for this sleep.
      files: {
        "test/unit/a.test.ts": `${sessionChild(ready, { record: true, unmark: false })}wait\n`,
      },
      args: ["test/unit/a.test.ts"],
      env: { DEVD_GATE_LOCK: lock },
      signal: abort.signal,
      abortGraceMs: 15_000,
    });
    try {
      expect(await pollUntil(() => existsSync(ready), 20_000)).toBe(true);
      [child] = startedIn(ready);
      if (child === undefined) throw new Error("detached test left no process receipt");
      expect(await stillRunning(child)).toBe(true);
      abort.abort();
      const started = child;
      expect(await pollUntilAsync(async () => !(await stillRunning(started)), 5_000)).toBe(true);
      const result = await pending;
      expect(result.code).not.toBe(0);
      expect(result.timedOut).toBe(false);
      expect(await lockIsFree(lock)).toBe(true);
      expect(result.left).toEqual([]);
    } finally {
      abort.abort();
      if (child !== undefined && (await stillRunning(child))) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          /* already gone */
        }
      }
      await pending;
    }
  },
  TEST_MS,
);
