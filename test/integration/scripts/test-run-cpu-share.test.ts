/** cpu_share and over_half of scripts/test-run.sh, called in lib mode on raw /proc snapshots. */
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** One shell that sources the gate and runs every call: the source (the limits helper) and eight calls. */
const SHELL_MS = 20_000;
const ROOT_PID = 1000;
/** Ticks one core has in the 10 s window of an admission sample. */
const WINDOW = 1000;
const CORES = 4;

type Proc = {
  pid: number;
  ppid: number;
  utime?: number;
  stime?: number;
  cutime?: number;
  cstime?: number;
};

/** A raw snapshot: the cpu line of /proc/stat, then one /proc/<pid>/stat line per process. */
function snapshot(busy: number, window: number, procs: readonly Proc[]): string {
  const cpu = `cpu  ${busy} 0 0 ${window * CORES - busy} 0 0 0 0 0 0\n`;
  const lines = procs.map(
    (p) =>
      `${p.pid} (proc) S ${p.ppid} ${p.pid} 0 0 0 0 0 0 0 0 ` +
      `${p.utime ?? 0} ${p.stime ?? 0} ${p.cutime ?? 0} ${p.cstime ?? 0} 20 0 1 0 100 0 0\n`,
  );
  return cpu + lines.join("");
}

const foreign = (utime: number): Proc => ({ pid: 2000, ppid: 1, utime });
const ownTree = (k: number): Proc[] => [
  { pid: ROOT_PID, ppid: 1, utime: 100 + 400 * k },
  {
    pid: 1001,
    ppid: ROOT_PID,
    utime: 100 + 500 * k,
    stime: 50 + 300 * k,
    cutime: 1000 * k,
    cstime: 600 * k,
  },
];

/** [name, snapshot 1, snapshot 2, "foreign own busy"] */
const SHARES: [string, string, string, string][] = [
  [
    "a reaped grandchild is counted once in the own tree",
    snapshot(0, 0, [...ownTree(0), foreign(0)]),
    snapshot(3600, WINDOW, [...ownTree(1), foreign(800)]),
    "0.800 2.800 3.600",
  ],
  [
    "a foreign process alone is all foreign",
    snapshot(0, 0, [foreign(0)]),
    snapshot(1000, WINDOW, [foreign(1000)]),
    "1.000 0.000 1.000",
  ],
  [
    "a child of init next to the tree is foreign, not own",
    snapshot(0, 0, [{ pid: 1500, ppid: 1 }]),
    snapshot(2800, WINDOW, [{ pid: 1500, ppid: 1, utime: 2800 }]),
    "2.800 0.000 2.800",
  ],
  [
    "an empty window prints nothing",
    snapshot(0, 0, [foreign(0)]),
    snapshot(0, 0, [foreign(0)]),
    "",
  ],
];

test(
  "cpu_share splits the busy cores into foreign and own; over_half is above half the cores",
  async () => {
    const dir = tempDir();
    const calls: string[] = [];
    SHARES.forEach(([, one, two], i) => {
      writeFileSync(join(dir, `a${i}`), one);
      writeFileSync(join(dir, `b${i}`), two);
      calls.push(
        `out=$(cpu_share "${dir}/a${i}" "${dir}/b${i}") || echo "fail${i}=1"; echo "share${i}=$out"`,
      );
    });
    for (const [i, busy] of ["2.5", "2.000", "2.001", "0.800"].entries())
      calls.push(`over_half ${busy} && echo "half${i}=yes" || echo "half${i}=no"`);
    const r = await exec({
      cmd: "bash",
      args: ["-c", `source "${join(REPO_ROOT, "scripts/test-run.sh")}"\n${calls.join("\n")}`],
      purpose: "test: call cpu_share and over_half of the test gate",
      timeoutMs: SHELL_MS,
      cwd: REPO_ROOT,
      env: childEnv(join(dir, "home"), {
        TMPDIR: dir,
        DEVD_TEST_RUN_LIB: "1",
        DEVD_TEST_RUN_CORES: String(CORES),
        DEVD_VERIFY_PID: String(ROOT_PID),
        DEVD_GATE_LOCK: join(dir, "gate.lock"),
      }),
    });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).not.toMatch(/^fail\d+=1$/m);
    const got = new Map<string, string>();
    for (const line of r.stdout.split("\n")) {
      const eq = line.indexOf("=");
      if (eq > 0) got.set(line.slice(0, eq), line.slice(eq + 1));
    }
    for (const [i, [name, , , want]] of SHARES.entries()) {
      expect({ name, got: got.get(`share${i}`) }).toEqual({ name, got: want });
    }
    expect([0, 1, 2, 3].map((i) => got.get(`half${i}`))).toEqual(["yes", "no", "yes", "no"]);
  },
  SHELL_MS + 10_000,
);
