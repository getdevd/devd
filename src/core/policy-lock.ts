import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "./clock.ts";
import { acquireLock } from "./locks.ts";

/** Shared by config writes and automatic admission; always taken before spawn.lock. */
export async function policyLock(lockDir: string, clock: Clock, timeoutMs = 5_000) {
  mkdirSync(lockDir, { recursive: true });
  return acquireLock(join(lockDir, "policy.lock"), { timeoutMs }, { clock });
}
