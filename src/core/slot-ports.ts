import { join } from "node:path";
import type { Clock } from "./clock.ts";
import { acquireLock } from "./locks.ts";
import { err, ok, type Result } from "./result.ts";

/** Releases a lock. Calling it twice is harmless. */
export type Unlock = () => Promise<void>;

/**
 * What the box slot ledger asks of the host: the one lock for a ledger directory, the
 * two liveness probes of the old system's stale rule, and the read of a session's tmux
 * server pid. Tests replace all four.
 */
export type SlotPorts = {
  /** Takes the ledger lock: waits at most 30 s, or says why it could not. */
  readonly lock: (dir: string) => Promise<Result<Unlock, string>>;
  /** Whether the DEFAULT tmux socket has a session of this name (`tmux has-session -t`). */
  readonly tmuxHasSession: (name: string) => Promise<boolean>;
  /** Whether `kill -0 <pid>` succeeds. */
  readonly pidAlive: (pid: number) => boolean;
  /** The pid of the tmux server on the socket `devd-<session id>`, or null. */
  readonly serverPid: (sessionId: string) => Promise<number | null>;
};

/** How long a take waits for the lock, as the old script's `flock -w 30`. */
const LOCK_WAIT_S = 30;
const POLL_MS = 100;

/** `kill -0`: true when the process exists and may be signalled. */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * The real lock: the flock(2) lock of `acquireLock` on `<dir>/slots.lock`. It waits 30 s,
 * the kernel drops it when the holder dies, and it also excludes a `flock` program on the
 * same file. A lock directory that an older devd left is ignored.
 */
export function hostSlotLock(opts: {
  readonly clock: Clock;
  readonly env: Readonly<Record<string, string | undefined>>;
}): SlotPorts["lock"] {
  return async (dir) => {
    const file = join(dir, "slots.lock");
    let taken: Awaited<ReturnType<typeof acquireLock>>;
    try {
      taken = await acquireLock(
        file,
        { timeoutMs: LOCK_WAIT_S * 1000, pollMs: POLL_MS },
        { clock: opts.clock, label: "box slot" },
      );
    } catch (e) {
      return err(`box slot lock failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!taken.ok) return err(`box slot lock busy: ${file}`);
    const lock = taken.value;
    return ok(async () => lock.release());
  };
}
