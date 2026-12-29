/**
 * A real lock holder in its own process. argv: <lock path> <ready file>.
 * It takes the lock, writes the ready file, then waits to be killed.
 */
import { writeFileSync } from "node:fs";
import { systemClock } from "../../../src/core/clock.ts";
import { acquireLock } from "../../../src/core/locks.ts";
import { parkUntilKilled } from "../../helpers/race.ts";

const [lockPath, readyFile] = Bun.argv.slice(2);
if (lockPath === undefined || readyFile === undefined) {
  console.error("usage: lock-holder.worker.ts <lock path> <ready file>");
  process.exit(2);
}
const lock = await acquireLock(lockPath, { timeoutMs: 1 }, { clock: systemClock });
if (!lock.ok) process.exit(1);
writeFileSync(readyFile, String(process.pid));
// Hold the lock until the test kills this process.
parkUntilKilled();
