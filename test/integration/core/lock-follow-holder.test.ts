import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Clock, FakeClock } from "../../../src/core/clock.ts";
import { acquireLock } from "../../../src/core/locks.ts";
import { tempDir } from "../../helpers/tmp.ts";

const FOLLOW = { graceMs: 60_000, capMs: 7_200_000 };
const OWN = 600_000;

/** A clock that runs `onTick` each time a waiter sleeps, with the time after the sleep. */
function watched(clock: FakeClock, onTick: (now: number) => void): Clock {
  return {
    now: () => clock.now(),
    timer: (ms, fn) => clock.timer(ms, fn),
    sleep: async (ms) => {
      await clock.sleep(ms);
      onTick(clock.now());
    },
  };
}

describe("a waiter follows the holder's own hold limit", () => {
  test("it waits past its own bound while the holder may still hold, then takes the lock", async () => {
    const path = join(tempDir(), "gate.lock");
    const clock = new FakeClock(0);
    const a = await acquireLock(
      path,
      { timeoutMs: 0 },
      { clock, label: "A-1", limitMs: 2_400_000 },
    );
    if (!a.ok) throw new Error("A did not take the lock");
    const seen = watched(clock, (now) => {
      if (now >= 1_800_000) a.value.release();
    });
    const b = await acquireLock(
      path,
      { timeoutMs: OWN, pollMs: 1_000, followHolder: FOLLOW },
      { clock: seen, label: "B-1" },
    );
    expect(b.ok).toBe(true);
    if (b.ok) b.value.release();
  });

  test("it gives up when the holder passes its limit plus the grace", async () => {
    const path = join(tempDir(), "gate.lock");
    const clock = new FakeClock(0);
    const a = await acquireLock(
      path,
      { timeoutMs: 0 },
      { clock, label: "A-1", limitMs: 2_400_000 },
    );
    if (!a.ok) throw new Error("A did not take the lock");
    const b = await acquireLock(
      path,
      { timeoutMs: OWN, pollMs: 1_000, followHolder: FOLLOW },
      { clock, label: "B-1" },
    );
    expect(b.ok).toBe(false);
    if (!b.ok && b.error.kind === "held") {
      expect(b.error.waitedMs).toBe(2_460_000);
      expect(b.error.holderLabel).toBe("A-1");
    }
    a.value.release();
  });

  test("a record with no limit is waited for the waiter's own bound", async () => {
    const path = join(tempDir(), "gate.lock");
    const clock = new FakeClock(0);
    const a = await acquireLock(path, { timeoutMs: 0 }, { clock, label: "A-1" });
    if (!a.ok) throw new Error("A did not take the lock");
    const b = await acquireLock(
      path,
      { timeoutMs: OWN, pollMs: 1_000, followHolder: FOLLOW },
      { clock, label: "B-1" },
    );
    expect(!b.ok && b.error.kind === "held" ? b.error.waitedMs : null).toBe(OWN);
    a.value.release();
  });

  test("the cap also bounds a waiter whose own bound is longer and a record with no limit", async () => {
    const path = join(tempDir(), "gate.lock");
    const clock = new FakeClock(0);
    const a = await acquireLock(path, { timeoutMs: 0 }, { clock, label: "A-1" });
    if (!a.ok) throw new Error("A did not take the lock");
    const b = await acquireLock(
      path,
      // hygiene-allow real-deadline: counted on the test's own clock, which only the test moves.
      { timeoutMs: 20_000_000, pollMs: 60_000, followHolder: FOLLOW },
      { clock },
    );
    expect(!b.ok && b.error.kind === "held" ? b.error.waitedMs : null).toBe(7_200_000);
    a.value.release();
  });

  test("the wait never passes the cap, whatever limit the holder wrote", async () => {
    const path = join(tempDir(), "gate.lock");
    const clock = new FakeClock(0);
    const a = await acquireLock(path, { timeoutMs: 0 }, { clock, limitMs: 90_000_000 });
    if (!a.ok) throw new Error("A did not take the lock");
    const b = await acquireLock(
      path,
      { timeoutMs: OWN, pollMs: 60_000, followHolder: FOLLOW },
      { clock },
    );
    expect(!b.ok && b.error.kind === "held" ? b.error.waitedMs : null).toBe(7_200_000);
    a.value.release();
  });

  test("the record's time is when the lock was taken, not when the call began", async () => {
    const path = join(tempDir(), "gate.lock");
    const clock = new FakeClock(0);
    const first = await acquireLock(path, { timeoutMs: 0 }, { clock, label: "A-0" });
    if (!first.ok) throw new Error("A-0 did not take the lock");
    const seen = watched(clock, (now) => {
      if (now >= 900_000) first.value.release();
    });
    const a = await acquireLock(
      path,
      // hygiene-allow real-deadline: counted on the test's own clock, which only the test moves.
      { timeoutMs: 1_000_000, pollMs: 1_000 },
      { clock: seen, label: "A-1", limitMs: 2_400_000 },
    );
    if (!a.ok) throw new Error("A-1 did not take the lock");
    const record = JSON.parse(readFileSync(path, "utf8"));
    expect(record.acquired_at).toBe(900_000);
    expect(record.limit_ms).toBe(2_400_000);
    // B queued behind A-1 is still waiting 3 200 000 ms after A-1's call began.
    const releaseAt = 3_300_000;
    const later = watched(clock, (now) => {
      if (now >= releaseAt) a.value.release();
    });
    const b = await acquireLock(
      path,
      { timeoutMs: OWN, pollMs: 1_000, followHolder: FOLLOW },
      { clock: later, label: "B-1" },
    );
    expect(b.ok).toBe(true);
    if (b.ok) b.value.release();
  });
});
