/**
 * scripts/test-run.sh, the test gate, on fake test trees (part 3 of 5; the helpers are in
 * test/helpers/test-run-fixture.ts). The cases run at once: each has its own root and its own
 * system temp dir, and every case proves the gate removes its run root when it ends.
 */
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { wallSeconds } from "../../helpers/env.ts";
import { type Started, startedIn, stillRunning } from "../../helpers/proc.ts";
import { pollUntil, pollUntilAsync } from "../../helpers/race.ts";
import {
  awaitReady,
  caseDir,
  GATE_MS,
  gate,
  hasFlockChild,
  holdClock,
  holdLock,
  linuxOnly,
  loadCounter,
  lockFile,
  lockIsFree,
  NEVER,
  QUICK_S,
  sessionChild,
  TEST_MS,
  UNIT_OK,
} from "../../helpers/test-run-fixture.ts";

describe("scripts/test-run.sh: the machine lock", () => {
  test.concurrent(
    "a gate killed with SIGKILL frees the lock at once, while its test child runs on",
    async () => {
      const lock = lockFile();
      const dir = caseDir();
      const ready = join(dir, "ready");
      const childFile = join(dir, "child");
      let gatePid = 0;
      const pending = gate({
        // The test child ends by its own deadline (3 s), not by the gate's supervisor.
        files: {
          // hygiene-allow real-deadline: the child outlives the wait on purpose; the case ends it, not the sleep.
          "test/unit/a.test.ts": `sleep 3 &\necho $! > "${childFile}"\necho ok > "${ready}"\nwait\n`,
        },
        // A named file: no ceiling watchdog to keep the output pipe open after the kill.
        args: ["test/unit/a.test.ts"],
        env: { DEVD_GATE_LOCK: lock },
        started: (pid) => {
          gatePid = pid;
        },
      });
      try {
        expect(await pollUntil(() => existsSync(ready), 20_000)).toBe(true);
        expect(await lockIsFree(lock)).toBe(false);
        process.kill(gatePid, "SIGKILL");
        expect(await pollUntilAsync(() => lockIsFree(lock), 1000)).toBe(true);
        const child = Number(readFileSync(childFile, "utf8"));
        // The child outlives the script, then ends at its own deadline.
        process.kill(child, 0);
        expect(
          await pollUntil(() => {
            try {
              process.kill(child, 0);
              return false;
            } catch {
              return true;
            }
          }, 10_000),
        ).toBe(true);
      } finally {
        await pending;
        if (existsSync(childFile)) {
          try {
            process.kill(Number(readFileSync(childFile, "utf8")), "SIGKILL");
          } catch {
            // already ended
          }
        }
      }
    },
    TEST_MS,
  );

  test.concurrent(
    "the hold cap kills a hung run and its groups; an unrelated waiter then runs after they are dead",
    async () => {
      const lock = lockFile();
      const dir = caseDir();
      const ready = join(dir, "ready");
      const pidsMark = join(dir, "pids");
      // The hold cap counts on a fake clock: it passes when the test moves the clock.
      const hold = holdClock();
      const hung = gate({
        files: {
          ...UNIT_OK,
          // hygiene-allow real-deadline: the run hangs until the hold cap kills it.
          "test/integration/hang.test.ts": `echo "$$" >> "${pidsMark}"\n${sessionChild(ready, { record: true, unmark: false })}${awaitReady(ready)}cut -d' ' -f1 "${ready}" >> "${pidsMark}"\nsleep 1000\n`,
        },
        budgets: { "hang.test.ts": 900 },
        constants: NEVER,
        args: ["test/integration/hang.test.ts"],
        env: { DEVD_GATE_LOCK: lock, DEVD_TEST_RUN_LOCK_HOLD: "3", ...hold.env },
      });
      expect(await pollUntil(() => existsSync(ready), 20_000)).toBe(true);
      const startMark = join(dir, "start");
      let waiterPid = 0;
      const waiter = gate({
        files: {
          "test/unit/a.test.ts": `for p in $(cat "${pidsMark}"); do if kill -0 $p 2>/dev/null; then echo "alive $p" >> "${startMark}.bad"; fi; done\necho start >> "${startMark}"\n`,
        },
        env: { DEVD_GATE_LOCK: lock, DEVD_TEST_RUN_LOCK_WAIT: "30" },
        started: (pid) => {
          waiterPid = pid;
        },
      });
      try {
        // The run holds the lock and the waiter is blocked on it: only now does the cap pass.
        expect(
          await pollUntilAsync(
            async () => waiterPid > 0 && (await hasFlockChild(waiterPid)),
            20_000,
          ),
        ).toBe(true);
        hold.set(3);
        const [h, w] = await Promise.all([hung, waiter]);
        expect(h.code).not.toBe(0);
        expect(h.timedOut).toBe(false);
        expect(w.code).toBe(0);
        expect(w.out).toContain("waiting for the gate lock");
        expect(existsSync(`${startMark}.bad`)).toBe(false);
        expect(readFileSync(startMark, "utf8")).toBe("start\n");
        for (const child of startedIn(ready, { exited: () => true }))
          expect(await stillRunning(child)).toBe(false);
      } finally {
        hold.set(3);
        await Promise.allSettled([hung, waiter]);
      }
    },
    TEST_MS,
  );

  test.concurrent(
    "a group that will not end stalls the cleanup: the watchdog says so and still frees the lock",
    async () => {
      const lock = lockFile();
      const dir = caseDir();
      const ready = join(dir, "ready");
      const flag = join(dir, "flag");
      // A clock that blocks once the file has started, until the test releases it, so the gate
      // cannot end by itself: the watchdog ends it, at the hold cap (2 s) and then the cleanup
      // wait (1 s) of its fake clock.
      const release = join(dir, "release");
      const clock = join(dir, "clock");
      writeFileSync(
        clock,
        `#!/bin/sh\nif [ -e "${flag}" ]; then while [ ! -e "${release}" ]; do sleep 0.05; done; fi\nexec perl -MTime::HiRes=clock_gettime,CLOCK_MONOTONIC -e 'printf "%d\\n", clock_gettime(CLOCK_MONOTONIC) * 1000'\n`,
      );
      chmodSync(clock, 0o755);
      const hold = holdClock();
      let gateStart: Started | undefined;
      const pending = gate({
        started: (pid) => {
          gateStart = { pid, startedS: wallSeconds() };
        },
        files: {
          ...UNIT_OK,
          // hygiene-allow real-deadline: the run hangs until the hold cap kills it.
          "test/integration/hang.test.ts": `${sessionChild(ready, { record: true, unmark: false })}${awaitReady(ready)}touch "${flag}"\nsleep 1000\n`,
        },
        budgets: { "hang.test.ts": 900 },
        constants: NEVER,
        args: ["test/integration/hang.test.ts"],
        env: {
          DEVD_GATE_LOCK: lock,
          DEVD_TEST_RUN_LOCK_HOLD: "2",
          DEVD_TEST_RUN_CLEANUP_WAIT: "1",
          DEVD_TEST_RUN_GROUP_ALIVE: "true",
          DEVD_TEST_RUN_CLOCK: clock,
          ...hold.env,
        },
      });
      try {
        // The run's group exists and the gate is blocked: the cap passes now.
        expect(await pollUntil(() => existsSync(flag), 20_000)).toBe(true);
        hold.set(2);
        // The watchdog sets its cleanup deadline, then kills the group (the group-alive probe
        // says it lives on, so the cleanup waits). The ended child shows it got that far.
        const [child] = startedIn(ready);
        if (child === undefined) throw new Error("the run's child left no record");
        expect(await pollUntilAsync(async () => !(await stillRunning(child)), 20_000)).toBe(true);
        hold.set(3);
        // The watchdog ends the gate. The blocked clock call, a copy of the gate, still holds
        // the lock: it lets go when the test releases the clock.
        const script = gateStart;
        if (script === undefined) throw new Error("the gate's pid was not seen");
        expect(await pollUntilAsync(async () => !(await stillRunning(script)), 20_000)).toBe(true);
        writeFileSync(release, "");
        const r = await pending;
        expect(r.out).toMatch(/gate: cleanup stalled, process groups [\d ]+ still alive/);
        expect(r.code).not.toBe(0);
        expect(r.timedOut).toBe(false);
        expect(await lockIsFree(lock)).toBe(true);
      } finally {
        hold.set(99);
        writeFileSync(release, "");
        await Promise.allSettled([pending]);
      }
    },
    TEST_MS,
  );

  linuxOnly(
    "a slow admission counts toward the hold cap: with 1 s of it left the run ends, with none left it is killed",
    async () => {
      // The load is high on the first reading and low on the second. The second reading moves
      // the hold clock, so the time between the lock and the start of the run is spent on the
      // cap. The cap can end the gate right after that move, but the first reading has already
      // printed "host loaded", so no host speed decides what the output holds.
      const ran = async (spent: number, file: string) => {
        const hold = holdClock();
        // The ceiling's timer is injected: it ends when the gate does, as the real timer would
        // not, so a gate that the cap kills leaves no timer process behind on a slow host.
        const ceiling = join(caseDir(), "ceiling");
        writeFileSync(ceiling, '#!/bin/sh\ntail --pid="$1" -f /dev/null\n');
        chmodSync(ceiling, 0o755);
        const counter = join(caseDir(), "n");
        const r = await gate({
          timeoutMs: 2 * GATE_MS,
          files: { "test/unit/a.test.ts": file },
          env: {
            DEVD_GATE_LOCK: lockFile(),
            DEVD_TEST_RUN_LOCK_HOLD: "5",
            DEVD_TEST_RUN_LOAD_CMD: `${loadCounter(counter, "20", "0.1", 1)}; [ "$c" -eq 2 ] && ${hold.setCmd(spent)}; true`,
            DEVD_TEST_RUN_CORES: "2",
            DEVD_TEST_RUN_WATCHDOG_CMD: ceiling,
            ...hold.env,
          },
        });
        expect(r.out).toContain("host loaded");
        return r;
      };
      const inside = await ran(2, "exit 0\n");
      expect(inside.code).toBe(0);
      // The run blocks, with no timer, until the hold cap kills it.
      const over = await ran(5, "tail -f /dev/null\n");
      expect(over.timedOut).toBe(false);
      expect(over.code).not.toBe(0);
    },
    2 * (2 * GATE_MS) + 15_000,
  );

  test.concurrent(
    "two gates started together never run their tests at the same time",
    async () => {
      const lock = lockFile();
      const dir = caseDir();
      const marks = join(dir, "marks");
      const release = join(dir, "release");
      // The file marks its start and then holds until the test releases it (at most 30 s).
      const file = `echo "start $(date +%s%N)" >> "${marks}"\nn=0\nwhile [ ! -e "${release}" ] && [ $n -lt 300 ]; do n=$((n + 1)); sleep 0.1; done\n[ -e "${release}" ] || exit 1\necho "end $(date +%s%N)" >> "${marks}"\n`;
      const env = { DEVD_GATE_LOCK: lock };
      const pids: number[] = [];
      const tree = {
        files: { "test/unit/a.test.ts": file },
        env,
        started: (p: number) => pids.push(p),
      };
      const first = gate(tree);
      const second = gate(tree);
      let both: Awaited<ReturnType<typeof gate>>[] = [];
      try {
        // One file runs. The other gate is blocked in flock, so its file cannot have started.
        const running = await pollUntil(() => existsSync(marks), 10_000);
        expect(running).toBe(true);
        const waiting = await pollUntilAsync(async () => {
          for (const pid of pids) if (await hasFlockChild(pid)) return true;
          return false;
        }, 8_000);
        expect(waiting).toBe(true);
        expect(readFileSync(marks, "utf8").trim().split("\n")).toHaveLength(1);
        writeFileSync(release, "");
        both = await Promise.all([first, second]);
      } finally {
        // On every path the file is released and both gates are awaited.
        writeFileSync(release, "");
        await Promise.allSettled([first, second]);
      }
      const [a, b] = both;
      if (a === undefined || b === undefined) throw new Error("no result");
      expect([a.code, b.code]).toEqual([0, 0]);
      const kinds = readFileSync(marks, "utf8")
        .trim()
        .split("\n")
        .map((l) => l.split(" ")[0]);
      expect(kinds).toEqual(["start", "end", "start", "end"]);
    },
    TEST_MS,
  );

  test.concurrent(
    "a busy lock: the waiting line names the holder, the wait cap ends in exit 3, bun never starts",
    async () => {
      const lock = lockFile();
      const holder = await holdLock(lock, "pid=4242 card=X started=1");
      try {
        const r = await gate({
          files: UNIT_OK,
          env: { DEVD_GATE_LOCK: lock, DEVD_TEST_RUN_LOCK_WAIT: "2" },
        });
        expect(r.out).toContain("gate: waiting for the gate lock held by pid=4242");
        expect(r.out).toContain("inconclusive: the gate lock is busy");
        expect(r.code).toBe(3);
        expect(r.bunArgs).toEqual([]);
      } finally {
        await holder.stop();
      }
    },
    TEST_MS,
  );

  test.concurrent(
    "an empty lock file names <unknown>; DEVD_GATE_HELD does not bypass the lock",
    async () => {
      const lock = lockFile();
      const holder = await holdLock(lock, "");
      try {
        const r = await gate({
          files: UNIT_OK,
          env: { DEVD_GATE_LOCK: lock, DEVD_TEST_RUN_LOCK_WAIT: "1", DEVD_GATE_HELD: "1" },
        });
        expect(r.out).toContain("held by <unknown>");
        expect(r.code).toBe(3);
        expect(r.bunArgs).toEqual([]);
      } finally {
        await holder.stop();
      }
    },
    TEST_MS,
  );

  test.concurrent(
    "a killed holder frees the lock even when a child of it lives on",
    async () => {
      const lock = lockFile();
      const holder = await holdLock(lock, "pid=1 card=- started=1");
      try {
        process.kill(holder.pid(), "SIGKILL");
        expect(await pollUntilAsync(() => lockIsFree(lock), 5000)).toBe(true);
        process.kill(holder.child(), 0);
        const r = await gate({
          files: UNIT_OK,
          env: { DEVD_GATE_LOCK: lock, DEVD_TEST_RUN_LOCK_WAIT: "1" },
        });
        expect(r.out).not.toContain("waiting");
        expect(r.code).toBe(0);
      } finally {
        // The holder is gone, so stopping its group signals nothing: end the child itself.
        try {
          process.kill(holder.child(), "SIGKILL");
        } catch {
          // already gone
        }
        await holder.stop();
      }
    },
    TEST_MS,
  );

  test.concurrent(
    "after a normal run the lock is free: no watchdog or child keeps it",
    async () => {
      const lock = lockFile();
      const r = await gate({ files: UNIT_OK, env: { DEVD_GATE_LOCK: lock } });
      expect(r.code).toBe(0);
      expect(await lockIsFree(lock)).toBe(true);
    },
    TEST_MS,
  );
});

describe("scripts/test-run.sh: where the run lives", () => {
  /** A unit file that records the TMPDIR its bun process was given. */
  const recordTmp = (file: string) => `printf '%s' "$TMPDIR" > "${file}"\n`;

  /** A shared-memory dir of its own, so a case never touches the machine's /dev/shm. */
  function shmDir(): string {
    const shm = join(caseDir(), "shm");
    mkdirSync(shm);
    return shm;
  }

  test.concurrent(
    "with TMPDIR unset and a usable shared-memory dir, the run lives in a fresh dir there and it is removed",
    async () => {
      const shm = shmDir();
      const seen = join(caseDir(), "seen");
      const r = await gate({
        files: { "test/unit/a.test.ts": recordTmp(seen) },
        env: { TMPDIR: "", DEVD_TEST_RUN_SHM: shm },
      });
      expect(r.code).toBe(0);
      expect(readFileSync(seen, "utf8")).toStartWith(`${shm}/devd-test-tmp.`);
      expect(readdirSync(shm)).toEqual([]);
      expect(r.left).toEqual([]);
    },
    TEST_MS,
  );

  test.concurrent(
    "a TMPDIR set by the caller is kept, and the shared-memory dir is not used",
    async () => {
      const shm = shmDir();
      const given = join(caseDir(), "given");
      mkdirSync(given);
      const seen = join(caseDir(), "seen");
      const r = await gate({
        files: { "test/unit/a.test.ts": recordTmp(seen) },
        env: { TMPDIR: given, DEVD_TEST_RUN_SHM: shm },
      });
      expect(r.code).toBe(0);
      expect(readFileSync(seen, "utf8")).toStartWith(`${given}/devd-test-run.`);
      expect(readdirSync(shm)).toEqual([]);
      expect(readdirSync(given)).toEqual([]);
    },
    TEST_MS,
  );

  test.concurrent(
    "with no usable shared-memory dir, the run lives in the system temp dir as before",
    async () => {
      const seen = join(caseDir(), "seen");
      const missing = join(caseDir(), "no-such-dir");
      const r = await gate({
        files: { "test/unit/a.test.ts": recordTmp(seen) },
        env: { TMPDIR: "", DEVD_TEST_RUN_SHM: missing },
      });
      expect(r.code).toBe(0);
      const tmp = readFileSync(seen, "utf8");
      expect(tmp).toMatch(/^\/tmp\/devd-test-run\.[^/]+\/1$/);
      expect(existsSync(dirname(tmp))).toBe(false);
      expect(existsSync(missing)).toBe(false);
    },
    TEST_MS,
  );

  test.concurrent(
    "an interrupt removes the shared-memory run dir",
    async () => {
      const shm = shmDir();
      const ready = join(caseDir(), "ready");
      let gatePid = 0;
      const pending = gate({
        files: {
          ...UNIT_OK,
          // hygiene-allow real-deadline: the child hangs until the test or the gate kills it.
          "test/integration/long.test.ts": `sleep 1000 & echo "$! $(date +%s)" > "${ready}"\nsleep 1000\n`,
        },
        budgets: { "long.test.ts": QUICK_S },
        env: { TMPDIR: "", DEVD_TEST_RUN_SHM: shm },
        started: (pid) => {
          gatePid = pid;
        },
      });
      let r: Awaited<typeof pending> | undefined;
      try {
        await pollUntil(() => existsSync(ready), 20_000);
        expect(existsSync(ready)).toBe(true);
        expect(readdirSync(shm)).toHaveLength(1);
      } finally {
        // Whatever the checks above found, the interrupt ends the gate and its file.
        if (gatePid > 0) process.kill(gatePid, "SIGINT");
        r = await pending;
      }
      expect(r.code).toBe(130);
      expect(readdirSync(shm)).toEqual([]);
      for (const child of startedIn(ready, { exited: () => true }))
        expect(await stillRunning(child)).toBe(false);
    },
    TEST_MS,
  );
});
