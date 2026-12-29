/**
 * One contender in the lock stress tests.
 * argv: <barrier dir> <index> <lock path> <owner file> <honest|saboteur>.
 *
 * Released with its peers, an honest contender takes the lock, then claims the owner
 * file with an exclusive create: if the file already exists, another process is inside
 * the lock at the same time, which is a mutual-exclusion violation. It holds the lock
 * across many event-loop turns (no sleeps), so an overlap has time to show, then
 * releases it and prints one JSON line: {"acquired":bool,"violation":bool,"reclaimed":bool}.
 * A saboteur only contends and then holds: the test kills it at a random moment, so it
 * dies mid-acquire or while holding, and leaves stale state for the others.
 */
import { closeSync, openSync, unlinkSync } from "node:fs";
import { systemClock } from "../../../src/core/clock.ts";
import { acquireLock } from "../../../src/core/locks.ts";
import { awaitStart, parkUntilKilled, turn } from "../../helpers/race.ts";

const [barrierDir, index, lockPath, ownerFile, mode] = Bun.argv.slice(2);
if (
  barrierDir === undefined ||
  index === undefined ||
  lockPath === undefined ||
  ownerFile === undefined ||
  (mode !== "honest" && mode !== "saboteur")
) {
  console.error(
    "usage: lock-contender.worker.ts <barrier dir> <index> <lock path> <owner file> <honest|saboteur>",
  );
  process.exit(2);
}

/** The real clock, but a poll only yields the event loop: there is no sleep. */
const clock = { now: systemClock.now, timer: systemClock.timer, sleep: turn };

awaitStart(barrierDir, index);
const lock = await acquireLock(lockPath, { timeoutMs: 15_000, pollMs: 1 }, { clock });
async function honest(owner: string): Promise<void> {
  if (!lock.ok) {
    console.log(JSON.stringify({ acquired: false, violation: false, reclaimed: false }));
    process.exitCode = 1;
    return;
  }
  let violation = false;
  let fd = -1;
  try {
    fd = openSync(owner, "wx");
  } catch {
    violation = true;
  }
  for (let i = 0; i < 200; i++) await turn();
  if (fd !== -1) {
    closeSync(fd);
    unlinkSync(owner);
  }
  lock.value.release();
  console.log(JSON.stringify({ acquired: true, violation, reclaimed: lock.value.reclaimed }));
}

// A saboteur holds whatever it got until the test kills it.
if (mode === "saboteur") parkUntilKilled();
else await honest(ownerFile);
