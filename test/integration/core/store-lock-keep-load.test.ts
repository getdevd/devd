import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";
import * as lockKeep from "../../unit/core/store-lock-keep.test.ts";

function open(path: string): Store {
  const opened = Store.open(path, new FakeClock(1_000), {});
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}

// Each worker says it is ready, then keeps one core busy until it is terminated.
const BUSY_SOURCE = 'postMessage("ready"); for (;;) {}';
const busy: Worker[] = [];
const closed: Promise<void>[] = [];
beforeAll(async () => {
  const ready: Promise<void>[] = [];
  for (let i = 0; i < 8; i++) {
    const worker = new Worker(URL.createObjectURL(new Blob([BUSY_SOURCE])));
    busy.push(worker);
    closed.push(new Promise((resolve) => worker.addEventListener("close", () => resolve())));
    ready.push(new Promise((resolve) => worker.addEventListener("message", () => resolve())));
  }
  // The hook's own test timeout bounds this wait.
  await Promise.all(ready);
});
afterAll(async () => {
  for (const worker of busy) worker.terminate();
  await Promise.all(closed);
});

// Not a named import: a missing export must fail a test, not stop the file from loading.
const heldLocks: NonNullable<(typeof lockKeep)["heldLocks"]> = (path, options) => {
  expect(typeof lockKeep.heldLocks).toBe("function");
  return lockKeep.heldLocks(path, options);
};

test("the lock-keep test file exports heldLocks", () => {
  expect(typeof lockKeep.heldLocks).toBe("function");
});

test("heldLocks reads again after a 0 and returns the real count of a live store", () => {
  const path = join(tempDir(), "devd.db");
  const live = open(path);
  live.appendEvent("probe", { n: 0 });
  let calls = 0;
  const count = heldLocks(path, {
    read: (p) => (++calls < 3 ? 0 : lockKeep.readHeldLocks(p)),
    sleep: () => {},
  });
  expect(calls).toBeGreaterThanOrEqual(3);
  expect(count).toBeGreaterThan(0);
  live.close();
});

test("heldLocks returns 0 within 2 s of reads and sleeps when the reader always returns 0", () => {
  let clock = 0;
  const count = heldLocks("unused", {
    read: () => {
      clock += 300;
      return 0;
    },
    sleep: (ms) => {
      clock += ms;
    },
    now: () => clock,
  });
  expect(count).toBe(0);
  // The last read may end a little after the deadline, never a whole round later.
  expect(clock).toBeLessThanOrEqual(2_000 + 300);
});

test.skipIf(process.platform !== "linux")(
  "the lock-keep checks pass 20 times with 8 busy loops running",
  () => {
    for (let run = 0; run < 20; run++) {
      const path = join(tempDir(), "devd.db");
      const live = open(path);
      live.appendEvent("probe", { n: run });
      expect(heldLocks(path)).toBeGreaterThan(0);
      const again = open(path);
      expect(heldLocks(path)).toBeGreaterThan(0);
      again.close();
      expect(heldLocks(path)).toBeGreaterThan(0);
      live.close();
    }
  },
);
