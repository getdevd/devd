import { beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import {
  buildHqShape,
  type ExpectedRow,
  HQ_SHAPE,
  type HqShape,
  SMALL_SHAPE,
  sessionIdOf,
} from "../../helpers/hq-shape.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

// The fixture holds the row counts HQ had when `devd sessions` took 45 s: 1 200 sessions,
// 50 000 events, 8 000 messages, 6 800 session buckets, 7 700 segment messages, 2 000 review
// verdicts and 4 276 log files (see HQ_SHAPE). Before the fix, the top cost was
// `hasCardDone`. Its 1 200 calls took 36.6 s CPU on this fixture (75.6 s inside the run,
// which asks twice per session): each call read the JSON of all 50 000 events.
// 10 % of 36.6 s is the budget.
const PRE_FIX_TOP_STEP_CPU_S = 36.6;
const TOP_STEP_BUDGET_CPU_S = PRE_FIX_TOP_STEP_CPU_S * 0.1;
/** CPU seconds the command may use, measured in the worker around the command. */
const CPU_BUDGET_S = 10;
/** The process deadline is a hang guard only; it is far above any loaded run. */
const HANG_GUARD_S = 90;
/** The burn run spends 12 s CPU before the command, so it must be over the budget. */
const SMALL_DEADLINE_S = HANG_GUARD_S;

export function withinCpuBudget(cpuS: number): boolean {
  return cpuS < CPU_BUDGET_S;
}
/** The output-equivalence run is not a speed test: it outlasts the documented 80 s pre-fix command. */
const ROWS_DEADLINE_S = HANG_GUARD_S;
/** Covers the fixture build, the child's deadline and its cleanup. */
/** Covers the fixture build, the 90 s row deadline and cleanup. */
const ROWS_TEST_TIMEOUT_MS = 120_000;
const SMALL_TEST_TIMEOUT_MS = 120_000;
/** A run that is too slow must fail an assertion, not this timeout. */
const TEST_TIMEOUT_MS = 100_000;

const Output = z.object({ name: z.string(), machine: z.string(), state: z.string() });

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

type Built = { template: string; expected: ExpectedRow[] };
const built = new Map<HqShape, Built>();

/** Builds the store of a shape once; the template is never opened by a test. */
function templateOf(shape: HqShape): Built {
  let b = built.get(shape);
  if (b === undefined) {
    // Not tempDir: the setup file removes those after each test; this one lasts to the file's end.
    const template = lastingTempDir("devd-sessions-hq-shape-t-", () => built.delete(shape));
    const worktree = join(template, "wt");
    mkdirSync(worktree);
    b = { template, expected: buildHqShape(template, shape, worktree) };
    built.set(shape, b);
  }
  return b;
}

/** A new home that holds its own copy of the template's db file, so no test shares state. */
function copyOfStore(shape: HqShape): { home: string; expected: ExpectedRow[] } {
  const { template, expected } = templateOf(shape);
  // Lasting: the runs start before the test that reads them, and the setup file removes `tempDir`s after each test.
  const home = lastingTempDir("devd-sessions-hq-shape-", () => {});
  mkdirSync(join(home, ".devd"));
  for (const f of ["devd.db", "config.json"])
    copyFileSync(join(template, ".devd", f), join(home, ".devd", f));
  symlinkSync(join(template, ".devd", "logs"), join(home, ".devd", "logs"));
  return { home, expected };
}

type Run = {
  expected: ExpectedRow[];
  rows: ExpectedRow[];
  code: number | null;
  timedOut: boolean;
  /** CPU seconds (user plus system) the worker spent on the command, as it measured them. */
  cpuS: number;
};

/**
 * Runs the command in a worker process with a real deadline. `run()` kills the worker's
 * process group at the deadline and reaps it before it returns, so no worker outlives the call.
 */
async function runSessions(shape: HqShape, deadlineS: number, burn?: "burn"): Promise<Run> {
  const { expected, home } = copyOfStore(shape);
  const running = expected.flatMap((row, i) => (row.state === "running" ? [sessionIdOf(i)] : []));
  const runningFile = join(home, "running.json");
  writeFileSync(runningFile, JSON.stringify(running));
  const res = await exec({
    cmd: process.execPath,
    args: [
      join(import.meta.dir, "sessions-hq-shape.worker.ts"),
      home,
      runningFile,
      ...(burn === undefined ? [] : [burn]),
    ],
    purpose: "test: devd sessions on a store of HQ's size",
    // hygiene-allow real-deadline: the test asserts that the command ends within this real time.
    timeoutMs: deadlineS * 1000,
    env: childEnv(home),
    maxOutputBytes: 4_000_000,
  });
  // A worker that hit the deadline or died prints no rows: report that through the Run, so
  // the test fails by assertion and not by a thrown parse error.
  const parsed = res.timedOut
    ? null
    : z.object({ sessions: z.array(Output), cpuS: z.number() }).safeParse(safeJson(res.stdout));
  const rows = parsed?.success
    ? parsed.data.sessions.map(({ name, machine, state }) => ({ name, machine, state }))
    : [];
  return {
    expected,
    rows,
    code: res.exitCode,
    timedOut: res.timedOut,
    cpuS: parsed?.success ? parsed.data.cpuS : Number.POSITIVE_INFINITY,
  };
}

// The bound is CPU in the command's own span, measured inside the worker. Load changes wall time,
// not CPU time, and the process deadline only catches a hung command.
let cpuRun: Promise<Run> | null = null;
const hqCpu = () => {
  cpuRun ??= runSessions(HQ_SHAPE, ROWS_DEADLINE_S);
  return cpuRun;
};

// The worker runs measure CPU time inside the worker, so they may run together on separate cores:
// the three runs start at once and each test reads its own result.
let burnRun: Promise<Run> | null = null;
const burned = () => {
  burnRun ??= runSessions(SMALL_SHAPE, SMALL_DEADLINE_S, "burn");
  return burnRun;
};

describe("devd sessions on a store of HQ's size", () => {
  beforeAll(() => {
    void hqCpu();
    void burned();
  });

  test(
    `the done-card check for ${HQ_SHAPE.sessions} sessions over ${HQ_SHAPE.events} events stays under ${TOP_STEP_BUDGET_CPU_S.toFixed(1)} s CPU`,
    () => {
      const { home } = copyOfStore(HQ_SHAPE);
      const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1_700_000_100_000));
      if (!opened.ok) throw new Error(opened.error.kind);
      try {
        const rows = opened.value.listSessions();
        expect(rows).toHaveLength(HQ_SHAPE.sessions);
        const before = process.cpuUsage();
        for (const row of rows) if (row.card_id !== null) opened.value.hasCardDone(row.card_id);
        const used = process.cpuUsage(before);
        expect((used.user + used.system) / 1e6).toBeLessThan(TOP_STEP_BUDGET_CPU_S);
      } finally {
        opened.value.close();
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    `the command uses under ${CPU_BUDGET_S} s CPU`,
    async () => {
      const run = await hqCpu();
      if (run.timedOut) throw new Error("command hung");
      expect(run.code).toBe(0);
      expect(withinCpuBudget(run.cpuS)).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    `a command that burns 12 s CPU first fails the ${CPU_BUDGET_S} s bound`,
    async () => {
      const run = await burned();
      if (run.timedOut) throw new Error("command hung");
      expect(run.code).toBe(0);
      expect(Number.isFinite(run.cpuS)).toBe(true);
      expect(run.cpuS).toBeGreaterThan(CPU_BUDGET_S);
      expect(withinCpuBudget(run.cpuS)).toBe(false);
      expect(withinCpuBudget(2)).toBe(true);
    },
    SMALL_TEST_TIMEOUT_MS,
  );

  test(
    "every output row of the HQ-sized store is the row the fixture holds",
    async () => {
      // The same command on the same store as the CPU test: one run serves both.
      const run = await hqCpu();
      expect(run.timedOut).toBe(false);
      expect(run.rows).toEqual(run.expected);
    },
    ROWS_TEST_TIMEOUT_MS,
  );

  test(
    "every output row of a small store is the row the fixture holds",
    async () => {
      const run = await runSessions(SMALL_SHAPE, HANG_GUARD_S);
      expect(run.code).toBe(0);
      expect(run.rows).toHaveLength(SMALL_SHAPE.sessions);
      expect(run.rows).toEqual(run.expected);
    },
    SMALL_TEST_TIMEOUT_MS,
  );
});
