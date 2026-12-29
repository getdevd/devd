/**
 * The number of integration files the gate runs at once: the memory-aware default, the cgroup
 * lookup and the explicit value. Each case runs the real script on a fake tree with 8 files,
 * each of which records how many files run at that moment.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lockEnv } from "../../helpers/killed-gate.ts";
import { pollUntil } from "../../helpers/race.ts";
import { caseDir, gate, UNIT_OK } from "../../helpers/test-run-fixture.ts";

/**
 * The cases run at once. The gate call ends in GATE_MS (30 s), which also ends the workers;
 * the controller then fails its next step within STEP_MS (5 s) and the 1.5 s window, and
 * the release loop and the await take under 10 s: 47 s at most. The deadline is 55 s and the
 * manifest budget is 60 s.
 */
const CASE_MS = 55_000;
const FILES = 8;
const names = Array.from({ length: FILES }, (_, i) => `f${i}.test.ts`);

/**
 * Files that register in `peak/ready` and wait until the controller creates `peak/go/<pid>`.
 * A file that is never released fails after 30 s, so the gate run fails: no timeout frees one.
 * On release it moves its marker to `peak/done`.
 */
function tree(dir: string) {
  const files: Record<string, string> = { ...UNIT_OK };
  for (const n of names) {
    files[`test/integration/${n}`] =
      `d='${dir}/peak'; : > "$d/ready/$$"; i=0\n` +
      `until [ -e "$d/go/$$" ]; do sleep 0.01; i=$((i+1)); [ $i -lt 3000 ] || exit 1; done\n` +
      `mv "$d/ready/$$" "$d/done/$$"\n`;
  }
  const budgets = Object.fromEntries(names.map((n) => [n, 30]));
  return { files, budgets };
}

/** How long the controller watches for a file above the cap, once the cap is reached. */
const WINDOW_MS = 1_500;
/** The longest wait for the held files to register or for a released file to leave. */
const STEP_MS = 5_000;

/**
 * Runs the gate and returns `peak`, the most files held at once. The controller holds every
 * file and releases them one at a time through the end of the run, so the gate can start the
 * next file only after one leaves. After the cap is reached it watches for one more for
 * WINDOW_MS. It releases all files and awaits the gate on every path.
 */
async function run(env: Record<string, string>, cap: number) {
  const root = caseDir();
  const dir = join(root, "peak");
  const ready = join(dir, "ready");
  const done = join(dir, "done");
  const go = join(dir, "go");
  for (const d of [ready, done, go]) mkdirSync(d, { recursive: true });
  const count = (d: string) => readdirSync(d).length;
  const running = gate({ ...tree(root), env: { ...lockEnv(), ...env } });
  let peak = 0;
  let failure: unknown;
  try {
    for (let left = FILES; left > 0; left--) {
      const want = Math.min(cap, left);
      expect(await pollUntil(() => count(ready) >= want, STEP_MS)).toBe(true);
      if (left === FILES) await pollUntil(() => count(ready) > cap, WINDOW_MS);
      peak = Math.max(peak, count(ready));
      const first = readdirSync(ready)[0];
      if (first === undefined) throw new Error("no held file to release");
      writeFileSync(join(go, first), "");
      expect(await pollUntil(() => existsSync(join(done, first)), STEP_MS)).toBe(true);
    }
  } catch (e) {
    failure = e;
  } finally {
    // Release every file still held, so the gate ends on every path.
    for (let i = 0; i < FILES * 2; i++) {
      for (const f of readdirSync(ready)) writeFileSync(join(go, f), "");
      if (count(done) >= FILES) break;
      await pollUntil(() => count(done) >= FILES, 200);
    }
  }
  const r = await running;
  if (failure !== undefined) throw failure;
  expect(r.code).toBe(0);
  expect(peak).toBeLessThanOrEqual(cap);
  return { out: r.out, peak };
}

/** A fake cgroup tree: `files` maps a path under the root to the text of its memory.max. */
function cgroup(files: Record<string, string>, process: string) {
  const root = join(caseDir(), "cg");
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(join(root, p, ".."), { recursive: true });
    writeFileSync(join(root, p), text);
  }
  const procFile = join(caseDir(), "proc-cgroup");
  writeFileSync(procFile, `0::${process}\n`);
  return { DEVD_TEST_RUN_CGROUP_ROOT: root, DEVD_TEST_RUN_PROC_CGROUP: procFile };
}

const GIB = 1024 ** 3;

describe("scripts/test-run.sh: file jobs", () => {
  test.concurrent(
    "a memory limit of 8 GiB on 16 cores runs 4 files at once; 1 GiB runs one",
    async () => {
      const a = run({ DEVD_TEST_RUN_CORES: "16", DEVD_TEST_RUN_MEMORY_GIB: "8" }, 4);
      const b = run({ DEVD_TEST_RUN_CORES: "16", DEVD_TEST_RUN_MEMORY_GIB: "1" }, 1);
      const [eight, one] = await Promise.all([a, b]);
      expect(eight.out).toContain("file jobs: 4 (limit 8 GiB, rule memory)");
      expect(eight.peak).toBe(4);
      expect(one.out).toContain("file jobs: 1 (limit 1 GiB, rule memory)");
      expect(one.peak).toBe(1);
    },
    CASE_MS,
  );

  test.concurrent(
    "no limit keeps the core default: 16 cores 16 files, 4 cores 2 files",
    async () => {
      const none = { DEVD_TEST_RUN_MEMORY_GIB: "" };
      const cg = cgroup({ "memory.max": "max\n" }, "/");
      const a = run({ ...none, ...cg, DEVD_TEST_RUN_CORES: "16" }, FILES);
      const b = run({ ...none, ...cg, DEVD_TEST_RUN_CORES: "4" }, 2);
      const [sixteen, four] = await Promise.all([a, b]);
      expect(sixteen.out).toContain("file jobs: 16 (limit none GiB, rule core)");
      expect(four.out).toContain("file jobs: 2 (limit none GiB, rule core)");
    },
    CASE_MS,
  );

  test.concurrent(
    "the limit is the smallest memory.max from the process cgroup up to the root",
    async () => {
      const tree6 = {
        "a/memory.max": `${6 * GIB}\n`,
        "a/b/memory.max": "max\n",
        "c/memory.max": `${GIB}\n`,
      };
      const base = { DEVD_TEST_RUN_CORES: "16", DEVD_TEST_RUN_MEMORY_GIB: "" };
      const a = run({ ...base, ...cgroup(tree6, "/a/b") }, 3);
      const b = run({ ...base, ...cgroup(tree6, "/c") }, 1);
      const [ab, c] = await Promise.all([a, b]);
      expect(ab.out).toContain("limit 6 GiB");
      expect(c.out).toContain("limit 1 GiB");
    },
    CASE_MS,
  );

  test.concurrent(
    "an explicit value beats the memory bound",
    async () => {
      const r = await run(
        {
          DEVD_TEST_RUN_CORES: "16",
          DEVD_TEST_RUN_MEMORY_GIB: "2",
          DEVD_TEST_RUN_FILE_JOBS: "5",
        },
        5,
      );
      expect(r.out).toContain("file jobs: 5 (limit 2 GiB, rule explicit)");
      expect(r.peak).toBe(5);
    },
    CASE_MS,
  );
});
