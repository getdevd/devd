import { describe, expect, test } from "bun:test";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { acquireLock } from "../../../src/core/locks.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { run } from "../../../src/core/run.ts";
import { childEnv } from "../../helpers/env.ts";
import { killGroupQuietly } from "../../helpers/proc.ts";
import { MAX_WORKERS, raceWorkers, turn, waitForFile } from "../../helpers/race.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** Every real child here: the controlled environment, with a HOME that does not exist. */
const CHILD_ENV = childEnv("/nonexistent/devd-test-home");

const HOLDER = join(import.meta.dir, "lock-holder.worker.ts");
const DEAD_RECORD = join(import.meta.dir, "lock-dead-record.worker.ts");
const CONTENDER = join(import.meta.dir, "lock-contender.worker.ts");

/**
 * A pid no process can have: above the largest pid Linux (2^22) or macOS (99999)
 * gives out. The locks never ask whether a recorded pid is alive (the kernel's flock
 * decides), so a record only needs a pid that is not this test's; the pid of a process
 * that has exited could be given to a new process during the test.
 */
const NO_SUCH_PID = 2 ** 22 + 1;

/**
 * The holder's own limit: it parks until killed, and its timeout reaps it if the test
 * fails before the kill. The test's budget is this plus time to reap it.
 */
const HOLDER_MS = 20_000;

describe("file locks", () => {
  test("ownership ends on release or replacement of the locked path", async () => {
    const dir = tempDir();
    const path = join(dir, "owned.lock");
    const take = () => acquireLock(path, { timeoutMs: 0 }, { clock: new FakeClock() });
    const first = await take();
    if (!first.ok) throw new Error("lock unavailable");
    try {
      expect(first.value.owns()).toBe(true);
      renameSync(path, join(dir, "old.lock"));
      const second = await take();
      if (!second.ok) throw new Error("replacement lock unavailable");
      try {
        expect(first.value.owns()).toBe(false);
        expect(second.value.owns()).toBe(true);
        first.value.release();
        expect(second.value.owns()).toBe(true);
      } finally {
        second.value.release();
      }
      expect(second.value.owns()).toBe(false);
    } finally {
      first.value.release();
    }
    expect(first.value.owns()).toBe(false);
  });
  test(
    "a live holder process makes a second acquirer wait its timeout, then refuse; once it is killed, its lock is reclaimed",
    async () => {
      const dir = tempDir();
      const lockPath = join(dir, "card.lock");
      const ready = join(dir, "ready");
      let holderPid = 0;
      const holderClock = new SupervisedClock();
      const holderRun = run(
        {
          cmd: process.execPath,
          args: [HOLDER, lockPath, ready],
          purpose: "test: lock holder",
          timeoutMs: HOLDER_MS,
          env: CHILD_ENV,
        },
        {
          clock: holderClock,
          logger: new MemoryLogger(holderClock),
          onSpawn: (p) => (holderPid = p),
        },
      );
      try {
        await waitForFile(ready, HOLDER_MS);
        const clock = new FakeClock(10_000);
        // A waiter that never refuses would loop on virtual time and starve the runner,
        // so the clock fails the test once a wait passes its timeout.
        const bounded = {
          now: () => clock.now(),
          timer: (ms: number, fn: () => void) => clock.timer(ms, fn),
          sleep: async (ms: number) => {
            if (clock.now() >= 13_000) throw new Error("waited past its timeout");
            await clock.sleep(ms);
          },
        };
        const second = await acquireLock(
          lockPath,
          // hygiene-allow real-deadline: counted on the test's own clock, which only the test moves.
          { timeoutMs: 3_000, pollMs: 250 },
          { clock: bounded },
        );
        expect(second).toEqual({
          ok: false,
          error: {
            kind: "held",
            path: lockPath,
            holderPid,
            holderLabel: null,
            holderSinceMs: expect.any(Number),
            waitedMs: 3_000,
          },
        });
        // It waited its whole timeout on the clock, not a moment less.
        expect(clock.now()).toBe(13_000);

        killGroupQuietly(holderPid);
        const ended = await holderRun;
        expect(ended.ok && ended.value.signal).toBe("SIGKILL");

        // hygiene-allow real-deadline: counted on the test's own clock, which only the test moves.
        const third = await acquireLock(lockPath, { timeoutMs: 3_000 }, { clock });
        expect(third.ok).toBe(true);
        if (!third.ok) return;
        expect(third.value.reclaimed).toBe(true);
        expect(clock.now()).toBe(13_000);
        expect(JSON.parse(readFileSync(lockPath, "utf8")).pid).toBe(process.pid);
        third.value.release();
        const fourth = await acquireLock(lockPath, { timeoutMs: 1 }, { clock });
        expect(fourth.ok && fourth.value.reclaimed).toBe(false);
        if (fourth.ok) fourth.value.release();
      } finally {
        killGroupQuietly(holderPid);
        // Reaped before the test ends; its own timeout bounds this if the kill missed.
        await holderRun;
      }
    },
    HOLDER_MS + 10_000,
  );

  test("a second acquirer in the same live process is refused too", async () => {
    const lockPath = join(tempDir(), "x.lock");
    const clock = new FakeClock();
    const a = await acquireLock(lockPath, { timeoutMs: 10 }, { clock });
    expect(a.ok).toBe(true);
    // hygiene-allow real-deadline: counted on the test's own clock, which only the test moves.
    const b = await acquireLock(lockPath, { timeoutMs: 500 }, { clock });
    expect(b.ok).toBe(false);
    if (a.ok) a.value.release();
    const c = await acquireLock(lockPath, { timeoutMs: 10 }, { clock });
    expect(c.ok).toBe(true);
    if (c.ok) c.value.release();
  });

  test("a holder that releases during the wait lets the waiter in", async () => {
    const lockPath = join(tempDir(), "y.lock");
    const clock = new FakeClock();
    const a = await acquireLock(lockPath, { timeoutMs: 10 }, { clock });
    if (!a.ok) throw new Error("first acquire failed");
    // A clock whose second sleep releases the holder: the waiter must then succeed.
    let sleeps = 0;
    const releasing = {
      now: () => clock.now(),
      timer: (ms: number, fn: () => void) => clock.timer(ms, fn),
      sleep: async (ms: number) => {
        sleeps += 1;
        if (sleeps === 2) a.value.release();
        await clock.sleep(ms);
      },
    };
    // hygiene-allow real-deadline: counted on the test's own clock, which only the test moves.
    const b = await acquireLock(lockPath, { timeoutMs: 5_000, pollMs: 100 }, { clock: releasing });
    expect(b.ok).toBe(true);
    expect(sleeps).toBe(2);
    if (b.ok) b.value.release();
  });

  test("onWait is called once for a held lock, with the holder's pid and label", async () => {
    const lockPath = join(tempDir(), "w.lock");
    const clock = new FakeClock(5_000);
    const a = await acquireLock(lockPath, { timeoutMs: 0 }, { clock, label: "MOX-9" });
    if (!a.ok) throw new Error("first acquire failed");
    const calls: unknown[] = [];
    const b = await acquireLock(
      lockPath,
      // hygiene-allow real-deadline: counted on the test's own clock, which only the test moves.
      { timeoutMs: 1_000, pollMs: 100 },
      { clock, onWait: (h) => calls.push(h) },
    );
    expect(calls).toEqual([{ pid: process.pid, label: "MOX-9", acquiredAt: 5_000 }]);
    expect(b).toEqual({
      ok: false,
      error: {
        kind: "held",
        path: lockPath,
        holderPid: process.pid,
        holderLabel: "MOX-9",
        holderSinceMs: 5_000,
        waitedMs: 1_000,
      },
    });
    a.value.release();
  });

  test("onWait is never called for a free lock", async () => {
    const lockPath = join(tempDir(), "f.lock");
    const calls: unknown[] = [];
    const a = await acquireLock(
      lockPath,
      // hygiene-allow real-deadline: counted on the test's own clock, which only the test moves.
      { timeoutMs: 1_000 },
      { clock: new FakeClock(), onWait: (h) => calls.push(h) },
    );
    expect(a.ok).toBe(true);
    expect(calls).toEqual([]);
    if (a.ok) a.value.release();
  });

  test("a record written by an older build (no label) still parses", async () => {
    const lockPath = join(tempDir(), "old.lock");
    const clock = new FakeClock();
    const holder = await acquireLock(lockPath, { timeoutMs: 0 }, { clock });
    if (!holder.ok) throw new Error("first acquire failed");
    // The older build's record has no label.
    writeFileSync(lockPath, JSON.stringify({ pid: NO_SUCH_PID, token: "t", acquired_at: 7 }));
    const calls: unknown[] = [];
    const waiter = await acquireLock(
      lockPath,
      { timeoutMs: 0 },
      { clock, onWait: (h) => calls.push(h) },
    );
    expect(calls).toEqual([{ pid: NO_SUCH_PID, label: null, acquiredAt: 7 }]);
    expect(waiter.ok).toBe(false);
    holder.value.release();
  });

  test.each([
    { timeoutMs: Number.NaN },
    { timeoutMs: Number.POSITIVE_INFINITY },
    { timeoutMs: -1 },
    // hygiene-allow real-deadline: counted on the test's own clock, which only the test moves.
    { timeoutMs: 1_000, pollMs: 0 },
    // hygiene-allow real-deadline: counted on the test's own clock, which only the test moves.
    { timeoutMs: 1_000, pollMs: Number.NaN },
    // hygiene-allow real-deadline: counted on the test's own clock, which only the test moves.
    { timeoutMs: 1_000, pollMs: Number.POSITIVE_INFINITY },
    // hygiene-allow real-deadline: counted on the test's own clock, which only the test moves.
    { timeoutMs: 1_000, pollMs: 0.5 },
  ])("invalid wait options %p are refused before any wait", async (options) => {
    const dir = tempDir();
    // Someone holds the lock, so a broken check would wait (or spin) instead of refusing.
    const clock = new FakeClock();
    const holder = await acquireLock(join(dir, "held.lock"), { timeoutMs: 0 }, { clock });
    let sleeps = 0;
    const counting = {
      now: () => clock.now(),
      timer: (ms: number, fn: () => void) => clock.timer(ms, fn),
      sleep: async (ms: number) => {
        sleeps += 1;
        if (sleeps > 100) throw new Error("spinning");
        await clock.sleep(ms);
      },
    };
    const res = await acquireLock(join(dir, "held.lock"), options, { clock: counting }).catch(
      (e: unknown) => ({ thrown: String(e) }),
    );
    expect({ res, sleeps }).toEqual({
      res: { ok: false, error: { kind: "invalid-options", problems: expect.any(String) } },
      sleeps: 0,
    });
    if (holder.ok) holder.value.release();
  });

  test("a lock file naming a dead pid while a live process holds the lock (and a live reclaim guard) is refused at the deadline, without spinning", async () => {
    const lockPath = join(tempDir(), "z.lock");
    const dead = NO_SUCH_PID;
    // Its own process: a lock that spins without yielding would hang this runner.
    // Supervised, so a spinning lock is killed at the timeout and the test fails.
    const workerClock = new SupervisedClock();
    const ran = await run(
      {
        cmd: process.execPath,
        args: [DEAD_RECORD, lockPath, String(dead)],
        purpose: "test: dead record, live holder",
        // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
        timeoutMs: 15_000,
        env: CHILD_ENV,
      },
      { clock: workerClock, logger: new MemoryLogger(workerClock) },
    );
    if (!ran.ok) throw new Error(`could not start the worker: ${ran.error.kind}`);
    const res = ran.value;
    expect({ timedOut: res.timedOut, exitCode: res.exitCode }).toEqual({
      timedOut: false,
      exitCode: 0,
    });
    expect(JSON.parse(res.stdout)).toEqual({
      result: {
        ok: false,
        error: {
          kind: "held",
          path: lockPath,
          holderPid: dead,
          holderLabel: null,
          holderSinceMs: 10_000,
          waitedMs: 3_000,
        },
      },
      now: 13_000,
      // 3000 ms in polls of 250 ms: a bounded wait, not a spin.
      sleeps: 12,
    });
  }, 30_000);
});

const ContenderLine = z.strictObject({
  acquired: z.boolean(),
  violation: z.boolean(),
  reclaimed: z.boolean(),
});

/** Honest contenders for a stale lock: every worker a race may start. */
const CONTENDERS = MAX_WORKERS;
const ROUNDS = 6;
/** The chaos rounds split the workers: most honest, the rest killed at random. */
const CHAOS_HONEST = 4;
const SABOTEURS = MAX_WORKERS - CHAOS_HONEST;
const PREEMPTIONS = 60;
/** One race's own deadline, and the room each sequential race gets for setup and cleanup. */
const RACE_MS = 10_000;
const RACE_ROOM_MS = 5_000;
/** A test's budget: every sequential race at its full deadline, plus cleanup. */
const raceBudget = (rounds: number) => rounds * (RACE_MS + RACE_ROOM_MS) + RACE_ROOM_MS;
const CHAOS_ROUNDS = 8;

/** A deterministic pseudo-random sequence, so a failure can be replayed. */
function seeded(seed: number): () => number {
  let x = seed;
  return () => {
    x = (x * 1_103_515_245 + 12_345) % 2_147_483_648;
    return x / 2_147_483_648;
  };
}

function signalQuietly(pid: number, signal: "SIGSTOP" | "SIGCONT"): void {
  try {
    process.kill(pid, signal);
  } catch {
    // already gone
  }
}

/**
 * Forced preemption: freezes a random worker for a few event-loop turns, many times
 * over, so a worker can be stopped between any two of its steps while its peers run
 * on. A protocol with a check-then-act gap shows it here; one without, does not.
 */
async function preempt(pids: readonly number[], random: () => number, times: number) {
  try {
    for (let i = 0; i < times; i++) {
      const pid = pids[Math.floor(random() * pids.length)] ?? 0;
      signalQuietly(pid, "SIGSTOP");
      const hold = 1 + Math.floor(random() * 4);
      for (let t = 0; t < hold; t++) await turn();
      signalQuietly(pid, "SIGCONT");
    }
  } finally {
    for (const pid of pids) signalQuietly(pid, "SIGCONT");
  }
}

describe("file locks under real contention", () => {
  test(
    "several processes racing for a stale lock (dead holder, dead reclaim guard) never hold it at once, and exactly one reclaims it",
    async () => {
      const dead = NO_SUCH_PID;
      const stale = (token: string) => JSON.stringify({ pid: dead, token, acquired_at: 1 });
      const random = seeded(1_012);
      const rounds: { failedExits: number; violations: number; reclaimed: number }[] = [];
      for (let round = 0; round < ROUNDS; round++) {
        const dir = tempDir();
        const lockPath = join(dir, "card.lock");
        // A holder and a reclaimer that both died mid-way: the forced stale state.
        writeFileSync(lockPath, stale(`dead-holder-${round}`));
        writeFileSync(`${lockPath}.reclaim`, stale(`dead-guard-${round}`));
        const outs = await raceWorkers(
          CONTENDER,
          Array.from({ length: CONTENDERS }, () => [lockPath, join(dir, "owner"), "honest"]),
          join(dir, "barrier"),
          (pids) => preempt(pids, random, PREEMPTIONS),
          RACE_MS,
        );
        const lines = outs.map((o) => ContenderLine.parse(JSON.parse(o.stdout)));
        rounds.push({
          failedExits: outs.filter((o) => o.exitCode !== 0).length,
          violations: lines.filter((l) => l.violation).length,
          reclaimed: lines.filter((l) => l.reclaimed).length,
        });
      }
      // Every contender got the lock, none overlapped another, and the stale lock was
      // taken over exactly once per round (later winners took a cleanly released lock).
      expect(rounds).toEqual(
        Array.from({ length: ROUNDS }, () => ({ failedExits: 0, violations: 0, reclaimed: 1 })),
      );
    },
    raceBudget(ROUNDS),
  );

  test(
    "honest processes never hold the lock at once while other contenders are killed at random moments (mid-acquire or holding)",
    async () => {
      const random = seeded(20_261_012);
      const rounds: { failedExits: number; violations: number; acquired: number }[] = [];
      for (let round = 0; round < CHAOS_ROUNDS; round++) {
        const dir = tempDir();
        const lockPath = join(dir, "card.lock");
        const owner = join(dir, "owner");
        const roles = Array.from({ length: CHAOS_HONEST + SABOTEURS }, (_, i) =>
          i < CHAOS_HONEST ? "honest" : "saboteur",
        );
        const outs = await raceWorkers(
          CONTENDER,
          roles.map((role) => [lockPath, owner, role]),
          join(dir, "barrier"),
          async (pids) => {
            // Kill each saboteur after a random number of event-loop turns.
            const order = pids
              .slice(CHAOS_HONEST)
              .map((pid) => ({ pid, at: Math.floor(random() * 40) }));
            order.sort((a, b) => a.at - b.at);
            let now = 0;
            for (const { pid, at } of order) {
              for (; now < at; now++) await turn();
              killGroupQuietly(pid);
            }
          },
          RACE_MS,
        );
        const honest = outs.slice(0, CHAOS_HONEST);
        const lines = honest.map((o) => ContenderLine.parse(JSON.parse(o.stdout)));
        rounds.push({
          failedExits: honest.filter((o) => o.exitCode !== 0).length,
          violations: lines.filter((l) => l.violation).length,
          acquired: lines.filter((l) => l.acquired).length,
        });
      }
      expect(rounds).toEqual(
        Array.from({ length: CHAOS_ROUNDS }, () => ({
          failedExits: 0,
          violations: 0,
          acquired: CHAOS_HONEST,
        })),
      );
    },
    raceBudget(CHAOS_ROUNDS),
  );
});
