import { expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

function open(path: string): Store {
  const opened = Store.open(path, new FakeClock(1_000), {});
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}

/** A count of 0 is read again for this long, `READ_GAP_MS` apart. */
const WAIT_MS = 2_000;
const READ_GAP_MS = 10;

export function readHeldLocks(path: string): number {
  const ino = statSync(path).ino;
  return readFileSync("/proc/locks", "utf8")
    .split("\n")
    .filter((line) => line.includes(` ${process.pid} `) && line.includes(`:${ino} `)).length;
}

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Monotonic milliseconds; the default time source of `heldLocks`. */
function uptimeMs(): number {
  return process.uptime() * 1000;
}

export type HeldLocksOptions = {
  /** Reads the count once; the default reads /proc/locks. */
  readonly read?: (path: string) => number;
  /** Waits `ms` between two reads; the default blocks the thread. */
  readonly sleep?: (ms: number) => void;
  /** Monotonic milliseconds; the default is the process uptime. */
  readonly now?: () => number;
};

/**
 * The kernel's record locks of this process on the store file. A WAL connection holds a
 * shared lock for as long as it is open; a peer that closes may delete the -wal and -shm
 * only when it can take the exclusive lock, which this lock prevents.
 *
 * The /proc/locks read can lag under load, so a count of 0 is read again until 2 s have
 * passed since the first read, reads included. A count above 0 returns at once.
 */
export function heldLocks(path: string, options: HeldLocksOptions = {}): number {
  const read = options.read ?? readHeldLocks;
  const sleep = options.sleep ?? pause;
  const now = options.now ?? uptimeMs;
  const deadline = now() + WAIT_MS;
  let count = read(path);
  for (let left = deadline - now(); count === 0 && left > 0; left = deadline - now()) {
    sleep(Math.min(READ_GAP_MS, left));
    count = read(path);
  }
  return count;
}

/** The unit tier waits on no real time, so the re-read of this test does not sleep. */
const held = (path: string): number => heldLocks(path, { sleep: () => {} });

test.skipIf(process.platform !== "linux")(
  "a second open in the same process keeps the first connection's lock on the store file",
  () => {
    const path = join(tempDir(), "devd.db");
    const live = open(path);
    live.appendEvent("probe", { n: 1 });
    expect(held(path)).toBeGreaterThan(0);

    // The poll and the CLIs open the store several times in one process.
    const again = open(path);
    expect(held(path)).toBeGreaterThan(0);
    again.close();
    expect(held(path)).toBeGreaterThan(0);
    live.close();
  },
);
