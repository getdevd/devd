/**
 * scripts/test-run.sh, the test gate: the report names why an integration file failed, as
 * the first failing test or as a reason word (timeout, crash or setup). The cases run at once.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { killedGate } from "../../helpers/killed-gate.ts";
import {
  caseDir,
  fakeClock,
  gate,
  linuxOnly,
  lockFile,
  QUICK_S,
  TEST_MS,
  UNIT_OK,
} from "../../helpers/test-run-fixture.ts";

const UNIT_REAL = {
  "test/unit/a.test.ts": 'import { test } from "bun:test";\ntest("ok", () => {});\n',
};

const whyLines = (out: string): string[] => out.split("\n").filter((l) => l.startsWith("why: "));

describe("scripts/test-run.sh failure report", () => {
  test.concurrent(
    "a failed file is named with its first failing test",
    async () => {
      const r = await gate({
        files: {
          ...UNIT_REAL,
          "test/integration/named.test.ts": [
            'import { expect, test } from "bun:test";',
            'test("passes first", () => expect(1).toBe(1));',
            'test("breaks second", () => expect(1).toBe(2));',
            'test("breaks third", () => expect(1).toBe(3));',
            "",
          ].join("\n"),
        },
        budgets: { "named.test.ts": QUICK_S },
        realBun: true,
      });
      expect(r.code).toBe(1);
      expect(whyLines(r.out)).toEqual([
        "why: test/integration/named.test.ts: first failing test: breaks second",
      ]);
    },
    TEST_MS,
  );

  test.concurrent(
    "a file that fails before any test runs is named with the reason setup",
    async () => {
      const r = await gate({
        files: {
          ...UNIT_REAL,
          "test/integration/setup.test.ts": 'throw new Error("no fixture");\n',
        },
        budgets: { "setup.test.ts": QUICK_S },
        realBun: true,
      });
      expect(r.code).toBe(1);
      expect(whyLines(r.out)).toEqual(["why: test/integration/setup.test.ts: reason: setup"]);
    },
    TEST_MS,
  );

  test.concurrent(
    "a file that a signal ends is named with the reason crash",
    async () => {
      const r = await gate({
        files: {
          ...UNIT_REAL,
          "test/integration/crash.test.ts": 'process.kill(process.pid, "SIGKILL");\n',
        },
        budgets: { "crash.test.ts": QUICK_S },
        realBun: true,
      });
      expect(r.code).toBe(1);
      expect(whyLines(r.out)).toEqual(["why: test/integration/crash.test.ts: reason: crash"]);
    },
    TEST_MS,
  );

  test.concurrent(
    "a file killed at its deadline is named with the reason timeout",
    async () => {
      const clock = fakeClock(caseDir());
      const r = await gate({
        // The file moves the fake clock to the ceiling, then hangs until the gate kills it.
        // hygiene-allow real-deadline: the child hangs until the gate kills it.
        files: { ...UNIT_OK, "test/integration/hang.test.ts": `${clock.setTo(6_000)}sleep 1000\n` },
        budgets: { "hang.test.ts": 1 },
        constants: { TOTAL_BUDGET_S: 1, CEILING_S: 6 },
        env: {
          DEVD_GATE_LOCK: lockFile(),
          DEVD_TEST_RUN_CORES: "8",
          DEVD_TEST_RUN_FILE_JOBS: "1",
          DEVD_TEST_RUN_CLOCK: clock.path,
          DEVD_TEST_RUN_LOAD_CMD: "echo 1",
          DEVD_TEST_RUN_WATCHDOG_S: "120",
        },
      });
      expect(r.code).toBe(1);
      expect(whyLines(r.out)).toEqual(["why: test/integration/hang.test.ts: reason: timeout"]);
    },
    TEST_MS,
  );
});

describe("scripts/test-run.sh ceiling watchdog", () => {
  linuxOnly(
    "a test can move the watchdog's real time away from the fake clock's ceiling",
    async () => {
      const dir = caseDir();
      const timer = join(dir, "timer");
      const clock = fakeClock(dir);
      const r = await gate({
        files: {
          ...UNIT_OK,
          // The file records the command line of the watchdog (a perl process that sleeps, then
          // signals the gate), then moves the clock to the ceiling.
          // hygiene-allow real-deadline: the file hangs until the gate kills it at its deadline.
          "test/integration/hang.test.ts": `for p in /proc/[0-9]*; do tr '\\0' ' ' < $p/cmdline 2>/dev/null; echo; done | grep -a 'kill "TERM"' > "${timer}"\n${clock.setTo(1_000)}sleep 60\n`,
        },
        budgets: { "hang.test.ts": QUICK_S },
        constants: { TOTAL_BUDGET_S: 1, CEILING_S: 1 },
        env: {
          DEVD_GATE_LOCK: lockFile(),
          DEVD_TEST_RUN_CORES: "8",
          DEVD_TEST_RUN_FILE_JOBS: "1",
          DEVD_TEST_RUN_CLOCK: clock.path,
          DEVD_TEST_RUN_LOAD_CMD: "echo 1",
          DEVD_TEST_RUN_WATCHDOG_S: "120",
        },
      });
      // The ceiling stays 1 s on the gate's clock; only the watchdog's real timer moves.
      expect(r.out).toContain("ceiling: 1 s, watchdog pid");
      expect(r.out).toContain("real timer 120 s");
      // The watchdog sleeps for the configured seconds, not for the ceiling.
      expect(readFileSync(timer, "utf8")).toMatch(/shift; kill "TERM", shift 120 \d+ ?\n/);
      expect(r.code).toBe(1);
    },
    TEST_MS,
  );

  test.concurrent(
    "the watchdog's real timer is the ceiling when no test moves it",
    async () => {
      const r = await gate({
        files: { ...UNIT_OK, "test/integration/ok.test.ts": "exit 0\n" },
        budgets: { "ok.test.ts": QUICK_S },
      });
      expect(r.out).toMatch(/ceiling: (\d+) s, watchdog pid \d+, real timer \1 s/);
      expect(r.code).toBe(0);
    },
    TEST_MS,
  );

  test.concurrent(
    "the busy-host hang gate keeps its watchdog far from the fake ceiling of 6 s",
    async () => {
      const r = await killedGate({ DEVD_TEST_RUN_LOAD_CMD: "echo 1" });
      expect(r.out).toContain("ceiling: 6 s, watchdog pid");
      expect(r.out).toContain("real timer 120 s");
    },
    TEST_MS,
  );
});
