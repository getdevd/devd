/**
 * scripts/test-run.sh: the 400 s total is a soft warning, the 600 s ceiling is the hard stop,
 * and every real failure still fails. Each case runs the script itself on a fake tree with a
 * fake clock (the helpers are in test/helpers/test-run-fixture.ts). The only real wait is the
 * 5 s watchdog case; the file it holds ends at 20 s at most; the longest chain in one test
 * is the gate start plus that wait, well inside the manifest budget.
 */

import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pollUntil } from "../../helpers/race.ts";
import { caseDir, fakeClock, gate, TEST_MS, UNIT_OK } from "../../helpers/test-run-fixture.ts";

const OVER = 410_000;

/** A gate whose unit file runs `body(setTo)` against a fake clock. */
function unitRun(
  body: (setTo: (ms: number) => string) => string,
  env: Record<string, string> = {},
) {
  const { path: clock, setTo } = fakeClock(caseDir());
  return gate({
    files: { "test/unit/a.test.ts": body(setTo) },
    env: { DEVD_TEST_RUN_CLOCK: clock, ...env },
  });
}

const classConfig = (cls: Record<string, number>) => ({
  lint: ["true"],
  test: ["true"],
  test_report: "junit.xml",
  verify: { gate: [cls] },
});
const TIERS = { unit_s: 15, integration_s: 40 };

describe("scripts/test-run.sh: soft total, hard ceiling", () => {
  test.concurrent(
    "a run over 400 s with every test passing reports the overrun and passes",
    async () => {
      const r = await unitRun((setTo) => setTo(OVER));
      expect(r.out).toMatch(/over budget: total 4[01]\d\.\d s \(target 400 s\)/);
      expect(r.out).not.toContain("the gate passed its ceiling");
      expect(r.code).toBe(0);
    },
    TEST_MS,
  );

  describe("a failure fails the run, with the total over 400 s", () => {
    test.concurrent(
      "a failing test",
      async () => {
        // A full run: one file passes, the clock goes past 400 s, and the next file fails.
        const { path: clock, setTo } = fakeClock(caseDir());
        const r = await gate({
          files: {
            ...UNIT_OK,
            "test/integration/a-ok.test.ts": `${setTo(OVER)}exit 0\n`,
            "test/integration/b-bad.test.ts": `${setTo(OVER)}exit 1\n`,
          },
          budgets: { "a-ok.test.ts": 120, "b-bad.test.ts": 120 },
          // One file at a time; the failing file also waits, bounded, until the gate has read 410 s.
          env: { DEVD_TEST_RUN_CLOCK: clock, DEVD_TEST_RUN_FILE_JOBS: "1" },
        });
        expect(r.out).toContain("test/integration/b-bad.test.ts failed (exit 1)");
        expect(r.out).toMatch(/total: 4\d\d\.\d s \(target 400 s;/);
        expect(r.code).not.toBe(0);
      },
      TEST_MS,
    );

    test.concurrent(
      "a killed test",
      async () => {
        // A full run: the file hangs, and the clock passes the ceiling, which kills it.
        const { path: clock, setTo } = fakeClock(caseDir());
        const r = await gate({
          files: {
            ...UNIT_OK,
            // hygiene-allow real-deadline: the file hangs until the gate kills it at its clock deadline.
            "test/integration/hang.test.ts": `${setTo(OVER)}${setTo(600_000)}sleep 1000\n`,
          },
          budgets: { "hang.test.ts": 120 },
          env: { DEVD_TEST_RUN_CLOCK: clock },
        });
        expect(r.out).toContain("test/integration/hang.test.ts was killed");
        expect(r.code).not.toBe(0);
      },
      TEST_MS,
    );

    test.concurrent(
      "a unit stage failure",
      async () => {
        const r = await unitRun((setTo) => `${setTo(OVER)}exit 1\n`);
        expect(r.timedOut).toBe(false);
        expect(r.out).toContain("the unit tier failed (exit 1)");
        expect(r.code).toBe(1);
      },
      TEST_MS,
    );

    test.concurrent(
      "an integration stage failure",
      async () => {
        const { path: clock, setTo } = fakeClock(caseDir());
        const r = await gate({
          files: { ...UNIT_OK, "test/integration/bad.test.ts": `${setTo(OVER)}exit 1\n` },
          budgets: { "bad.test.ts": 120 },
          env: { DEVD_TEST_RUN_CLOCK: clock },
        });
        expect(r.out).toContain("test/integration/bad.test.ts failed (exit 1)");
        expect(r.code).not.toBe(0);
      },
      TEST_MS,
    );

    test.concurrent(
      "a lint failure",
      async () => {
        // A test file outside both tiers fails the tier check that runs before any test.
        // The same tree without the stray file passes, so the stray file alone fails the run.
        const [clean, r] = [
          await gate({ files: UNIT_OK }),
          await gate({ files: { ...UNIT_OK, "test/stray.test.ts": "exit 0\n" } }),
        ];
        expect(clean.code).toBe(0);
        expect(r.out).toContain("test-tiers: 1 problem");
        expect(r.code).not.toBe(0);
        expect(r.bunArgs).toEqual([]);
      },
      TEST_MS,
    );
  });

  test.concurrent(
    "a run still active at the ceiling is stopped and fails; a run that ends first is not stopped",
    async () => {
      // The watchdog's real timer is set an hour out. Once the file has written its marker, the
      // test sends the watchdog's own signal (TERM to the gate), so the stop is not a race with
      // the file's start. The timer itself is covered in test-run-part4.test.ts.
      const dir = caseDir();
      const started = join(dir, "started");
      let gatePid = 0;
      const { path: clock, setTo } = fakeClock(caseDir());
      let ended = false;
      const running = gate({
        // hygiene-allow real-deadline: the file holds until the stop; the run would end after 20 s.
        files: { "test/unit/a.test.ts": `${setTo(1000)}echo up > "${started}"\nsleep 20\n` },
        env: { DEVD_TEST_RUN_WATCHDOG_S: "3600", DEVD_TEST_RUN_CLOCK: clock },
        started: (pid) => {
          gatePid = pid;
        },
      }).finally(() => {
        ended = true;
      });
      let stopped: Awaited<typeof running>;
      try {
        expect(await pollUntil(() => existsSync(started), 10_000)).toBe(true);
        process.kill(gatePid, "SIGTERM");
        stopped = await running;
      } finally {
        // On any failure above the gate is stopped and awaited, so no run outlives the test.
        if (gatePid !== 0 && !ended) {
          try {
            process.kill(gatePid, "SIGTERM");
          } catch {
            // already ended
          }
        }
        await running.catch(() => undefined);
      }
      expect(stopped.out).toContain("the gate passed its ceiling");
      expect(stopped.code).toBe(1);
      const early = await unitRun((setTo) => setTo(OVER));
      expect(early.out).not.toContain("the gate passed its ceiling");
      expect(early.code).toBe(0);
    },
    TEST_MS,
  );

  describe("the two levels are separate config keys", () => {
    test.concurrent(
      "total_s sets the warning and leaves the ceiling at 600 s",
      async () => {
        // 350 s is over the configured 300 s and under the default 400 s.
        const { path: clock, setTo } = fakeClock(caseDir());
        const r = await gate({
          files: { "test/unit/a.test.ts": setTo(350_000) },
          config: classConfig({ ...TIERS, total_s: 300 }),
          env: { DEVD_TEST_RUN_CLOCK: clock },
        });
        expect(r.out).toMatch(/over budget: total 3[45]\d\.\d s \(target 300 s\)/);
        expect(r.out).toMatch(/total: [\d.]+ s \(target 300 s;/);
        expect(r.out).toContain("ceiling: 600 s");
        expect(r.code).toBe(0);
      },
      TEST_MS,
    );

    test.concurrent(
      "ceiling_s sets the watchdog and leaves the warning at 400 s",
      async () => {
        const r = await gate({
          files: UNIT_OK,
          config: classConfig({ ...TIERS, ceiling_s: 900 }),
        });
        expect(r.out).toMatch(/total: [\d.]+ s \(target 400 s;/);
        expect(r.out).toMatch(/ceiling: 900 s, watchdog pid \d+, real timer 900 s/);
        expect(r.code).toBe(0);
        // The real watchdog cannot be fired here: its timer is the 900 s read above, and a
        // ceiling_s under 400 without total_s is refused by config validation (so no short real
        // case exists). test-run-part4 fires the real timer from a config ceiling.
        // A hanging file with the same config: the clock reaches 599.9 s and 600 s with the file
        // alive and the run goes on (the old default does not stop it); at 900 s the configured
        // ceiling stops it, and the warning level stays 400 s.
        const { path: clock, setTo } = fakeClock(caseDir());
        const hung = await gate({
          files: {
            // hygiene-allow real-deadline: the file hangs until the gate kills it at the 900 s deadline.
            "test/unit/a.test.ts": `${setTo(599_900, 2)}${setTo(600_000, 2)}${setTo(899_900, 2)}${setTo(900_000)}sleep 1000\n`,
          },
          config: classConfig({ ...TIERS, ceiling_s: 900 }),
          env: { DEVD_TEST_RUN_CLOCK: clock },
        });
        expect(hung.out).toContain("the unit tier passed its 900 s deadline");
        expect(hung.out).toMatch(/total: [\d.]+ s \(target 400 s;/);
        expect(hung.code).toBe(1);
      },
      TEST_MS,
    );

    test.concurrent(
      "a total_s above ceiling_s is refused",
      async () => {
        const r = await gate({
          files: UNIT_OK,
          config: classConfig({ ...TIERS, total_s: 80, ceiling_s: 70 }),
        });
        expect(r.code).toBe(2);
        expect(r.out).toContain("verify.gate[0].ceiling_s");
        expect(r.bunArgs).toEqual([]);
      },
      TEST_MS,
    );
  });
});
