/**
 * A gate whose one integration file hangs until the gate kills it at the ceiling, for the
 * busy-host cases of scripts/test-run.sh. The clock is injected. The file writes a started
 * marker and waits for a go marker before it moves the clock to the ceiling, so the kill
 * cannot come before the test phase of the gate has run for a moment of real time.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { waitForFile } from "./race.ts";
import {
  awaitReady,
  caseDir,
  fakeClock,
  gate,
  lockFile,
  QUICK_S,
  type Tree,
  UNIT_OK,
} from "./test-run-fixture.ts";

export const lockEnv = () => ({ DEVD_GATE_LOCK: lockFile(), DEVD_TEST_RUN_CORES: "8" });

/** The gate, held at the hang file: `started` and `reads` show its state; `release` lets it go. */
export function heldKilledGate(env: Record<string, string>, extra: Tree["files"] = {}) {
  const dir = caseDir();
  const clock = fakeClock(dir);
  const started = join(dir, "hang-started");
  const go = join(dir, "hang-go");
  const ran = gate({
    files: {
      ...UNIT_OK,
      ...extra,
      // hygiene-allow real-deadline: the child hangs until the gate kills it.
      "test/integration/hang.test.ts": `echo 1 > "${started}"\n${awaitReady(go)}${clock.setTo(6_000)}sleep 1000\n`,
    },
    budgets: {
      "hang.test.ts": QUICK_S,
      ...Object.fromEntries(
        Object.keys(extra).map((f) => [f.replace("test/integration/", ""), QUICK_S]),
      ),
    },
    constants: { TOTAL_BUDGET_S: 1, CEILING_S: 6 },
    // One file at a time: the hanging file moves the clock only after the others have ended.
    env: {
      ...lockEnv(),
      DEVD_TEST_RUN_FILE_JOBS: "1",
      DEVD_TEST_RUN_CLOCK: clock.path,
      // The file moves the clock to the ceiling. A real timer of the same 6 s would fire first
      // when a loaded host takes that long to start the file, before it writes its marker.
      DEVD_TEST_RUN_WATCHDOG_S: "120",
      ...env,
    },
  });
  return {
    ran,
    started,
    now: join(dir, "now"),
    reads: join(dir, "reads"),
    release: () => writeFileSync(go, "go\n"),
  };
}

/** The gate, released as soon as the test saw the hang file start. */
export async function killedGate(env: Record<string, string>, extra: Tree["files"] = {}) {
  const held = heldKilledGate(env, extra);
  // The gate is let go once the hang file started, and also when that wait fails.
  const release = (async () => {
    try {
      await waitForFile(held.started, 20_000);
    } finally {
      held.release();
    }
  })();
  const settled = await Promise.allSettled([release, held.ran]);
  const [released, ran] = settled;
  if (released.status === "rejected") throw released.reason;
  if (ran.status === "rejected") throw ran.reason;
  return ran.value;
}
