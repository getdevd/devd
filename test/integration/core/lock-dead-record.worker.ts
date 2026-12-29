/**
 * The "dead holder, live guard holder" case, run in its own process because a broken
 * lock spins without ever yielding, which would hang the test runner itself.
 * argv: <lock path> <dead pid>.
 *
 * The lock is really held by this live process, but its file names a dead pid, and a
 * reclaim guard names this live process. A second acquirer must wait its timeout on the
 * fake clock and then be refused; it must not loop forever.
 * Prints one JSON line: {"result":...,"now":N,"sleeps":N}.
 */
import { writeFileSync } from "node:fs";
import { FakeClock } from "../../../src/core/clock.ts";
import { acquireLock } from "../../../src/core/locks.ts";

const [lockPath, deadPidText] = Bun.argv.slice(2);
if (lockPath === undefined || deadPidText === undefined) {
  console.error("usage: lock-dead-record.worker.ts <lock path> <dead pid>");
  process.exit(2);
}
const deadPid = Number(deadPidText);
const clock = new FakeClock(10_000);
const first = await acquireLock(lockPath, { timeoutMs: 1 }, { clock, pid: deadPid });
if (!first.ok) {
  console.error("the first acquire failed");
  process.exit(2);
}
writeFileSync(
  `${lockPath}.reclaim`,
  JSON.stringify({ pid: process.pid, token: "live-guard", acquired_at: 0 }),
);
let sleeps = 0;
const counting = {
  now: () => clock.now(),
  timer: (ms: number, fn: () => void) => clock.timer(ms, fn),
  sleep: async (ms: number) => {
    sleeps += 1;
    await clock.sleep(ms);
  },
};
const second = await acquireLock(lockPath, { timeoutMs: 3_000, pollMs: 250 }, { clock: counting });
console.log(JSON.stringify({ result: second, now: clock.now(), sleeps }));
first.value.release();
