/** scripts/test-run.sh admission: a loaded host is refused within 30 s on the stub clock. */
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
import { tempDir } from "../../helpers/tmp.ts";

/** Each script call is cut off at 20 s, so a broken stub fails the test fast. */
const RUN_MS = 20_000;
const CORES = 4;
const START_MS = 1_000_000;

/** A raw admission snapshot: the cpu line of /proc/stat with `busy` ticks of `window` ticks per core. */
const snap = (busy: number, window: number) =>
  `cpu  ${busy} 0 0 ${window * CORES - busy} 0 0 0 0 0 0\n`;

type Gate = { code: number | null; out: string; elapsedS: number; markerExists: boolean };

/** Runs the real script; each admission sample gets a (before, after) pair of snapshots. */
async function gate(
  busyPerSample: readonly number[],
  files: readonly string[] = ["test/unit/a.test.ts"],
): Promise<Gate> {
  const dir = tempDir();
  const root = join(dir, "root");
  for (const sub of ["scripts", "lint", "test/integration", "test/unit"])
    mkdirSync(join(root, sub), { recursive: true });
  cpSync(join(REPO_ROOT, "scripts/test-run.sh"), join(root, "scripts/test-run.sh"));
  cpSync(join(REPO_ROOT, "lint/test-tiers.ts"), join(root, "lint/test-tiers.ts"));
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"));
  writeFileSync(join(root, "test/integration/manifest.json"), "[]");
  writeFileSync(join(root, "test/unit/a.test.ts"), "");
  const marker = join(dir, "marker");
  const bun = join(dir, "stub-bun");
  writeFileSync(bun, `#!/bin/sh\n: > "${marker}"\nexit 0\n`);
  chmodSync(bun, 0o755);

  // Snapshots: the command prints the next file; the last one repeats.
  // The first sample widens, and so takes a third snapshot, when the load is near the limit.
  const texts = busyPerSample.flatMap((busy, i) =>
    i === 0 && busy > 1000
      ? [snap(0, 0), snap(busy, 1000), snap(busy, 1000)]
      : [snap(0, 0), snap(busy, 1000)],
  );
  for (const [i, t] of texts.entries()) writeFileSync(join(dir, `snap-${i + 1}`), t);
  const counter = join(dir, "n");
  const snapCmd =
    `c=$(cat "${counter}" 2>/dev/null || echo 0); c=$((c+1)); echo $c > "${counter}"; ` +
    `[ $c -gt ${texts.length} ] && c=${texts.length}; cat "${join(dir, "snap-")}$c"`;

  // The stub clock: every wait of the gate moves it, so it counts each window and wait.
  const clockFile = join(dir, "clock-ms");
  writeFileSync(clockFile, `${START_MS}\n`);
  const now = join(dir, "now");
  const sleep = join(dir, "sleep");
  writeFileSync(now, `#!/bin/sh\ncat "${clockFile}"\n`);
  writeFileSync(
    sleep,
    `#!/bin/sh\necho $(( $(cat "${clockFile}") + $1 * 1000 )) > "${clockFile}"\n`,
  );
  chmodSync(now, 0o755);
  chmodSync(sleep, 0o755);

  const home = join(dir, "home");
  mkdirSync(home);
  const ran = await exec({
    cmd: "bash",
    args: [join(root, "scripts/test-run.sh"), ...files],
    purpose: "test: the test gate on a loaded host with a stub clock",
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
  const elapsedS = (Number(readFileSync(clockFile, "utf8").trim()) - START_MS) / 1000;
  return {
    code: ran.exitCode,
    out: ran.stdout + ran.stderr,
    elapsedS,
    markerExists: existsSync(marker),
  };
}

describe("scripts/test-run.sh fast refusal", () => {
  test("refuses a loaded host within 30 s", async () => {
    // 3.6 busy cores of 4 in every sample.
    const r = await gate([3600, 3600, 3600, 3600, 3600, 3600]);
    expect(r.code).toBe(3);
    expect(r.elapsedS).toBeLessThanOrEqual(30);
    expect(r.markerExists).toBe(false);
  }, 30_000);

  test("admits after one retry", async () => {
    const r = await gate([3600, 0]);
    expect(r.out).toContain("admitted on try 2");
    expect(r.code).toBe(0);
    expect(r.markerExists).toBe(true);
  }, 30_000);

  test("refusal line and ceiling", async () => {
    const r = await gate([3600, 3600, 3600]);
    const lines = r.out.split("\n").filter((l) => l.includes("inconclusive"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("foreign busy 3.600 of 4 cores");
    expect(lines[0]).toContain("30 s");
    // An unselected run on four cores prints the effective ceiling.
    const full = await gate([0], []);
    expect(full.code).toBe(0);
    expect(full.out).toMatch(/^ceiling: 600 s, /m);
  }, 50_000);
});
