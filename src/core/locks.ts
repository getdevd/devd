import { dlopen, FFIType } from "bun:ffi";
import {
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  openSync,
  readSync,
  statSync,
  writeSync,
} from "node:fs";
import { z } from "zod";
import type { Clock } from "./clock.ts";
import { assertNever, err, ok, type Result } from "./result.ts";

/** How often a waiter asks again for a held lock, unless it sets its own. */
export const LOCK_POLL_MS = 100;

/** What the lock file says about its holder. Advisory only: the OS lock decides. */
const Holder = z.strictObject({
  pid: z.number().int().positive(),
  token: z.string().min(1),
  acquired_at: z.number().int().nonnegative(),
  label: z.string().min(1).optional(),
  /** How long the holder may hold the lock; a waiter may wait that long. */
  limit_ms: z.number().int().positive().optional(),
});
type Holder = z.infer<typeof Holder>;

export type LockError =
  | {
      readonly kind: "held";
      readonly path: string;
      readonly holderPid: number;
      /** The holder's label, when its record has one. */
      readonly holderLabel: string | null;
      /** The holder's `acquired_at`, when its record can be read. */
      readonly holderSinceMs: number | null;
      readonly waitedMs: number;
    }
  | { readonly kind: "invalid-options"; readonly problems: string };

export function describeLockError(error: LockError): string {
  switch (error.kind) {
    case "held":
      return `lock ${error.path} is held by pid ${error.holderPid}; gave up after ${error.waitedMs} ms`;
    case "invalid-options":
      return `invalid lock options: ${error.problems}`;
    default:
      return assertNever(error);
  }
}

export type Lock = {
  readonly path: string;
  /** True when the previous holder died without releasing (its record was still there). */
  readonly reclaimed: boolean;
  /** The acquired descriptor is still bound to this path and has not been released. */
  owns(): boolean;
  release(): void;
};

export type LockDeps = {
  readonly clock: Clock;
  /** The pid written as the holder. Defaults to this process. */
  readonly pid?: number;
  /** Written into the record, so a waiter can say who holds the lock. */
  readonly label?: string;
  /** Written into the record as `limit_ms`: how long this holder may hold the lock. */
  readonly limitMs?: number;
  /** Called once, on the first failed try, with the holder's record (null if unreadable). */
  readonly onWait?: (
    holder: { pid: number; label: string | null; acquiredAt: number } | null,
  ) => void;
};

/** Finite numbers only: NaN or Infinity would make the wait loop never end. */
const LockOptions = z.strictObject({
  timeoutMs: z.number().finite().nonnegative(),
  pollMs: z.number().finite().min(1).default(LOCK_POLL_MS),
  /**
   * Wait while the holder's record says it may still hold: `acquired_at + limit_ms + graceMs`
   * is in the future, read at each poll, but never longer than `capMs` in all. A record with
   * no `limit_ms` is waited for up to `timeoutMs`.
   */
  followHolder: z
    .strictObject({
      graceMs: z.number().finite().nonnegative(),
      capMs: z.number().finite().positive(),
    })
    .optional(),
});
export type LockOptions = z.input<typeof LockOptions>;

// flock(2) operations; the same values on Linux and macOS.
const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;

function libcPath(): string {
  switch (process.platform) {
    case "linux":
      return "libc.so.6";
    case "darwin":
      return "/usr/lib/libSystem.B.dylib";
    default:
      throw new Error(`file locks are not supported on ${process.platform}`);
  }
}

let flockSymbol: ((fd: number, operation: number) => number) | null = null;

/** flock(2). The kernel drops the lock when the holder's process dies, however it dies. */
function flock(fd: number, operation: number): number {
  if (flockSymbol === null) {
    const libc = dlopen(libcPath(), {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    });
    flockSymbol = libc.symbols.flock;
  }
  return flockSymbol(fd, operation);
}

function readText(fd: number): string {
  const size = fstatSync(fd).size;
  const buf = Buffer.alloc(size);
  const read = size === 0 ? 0 : readSync(fd, buf, 0, size, 0);
  return buf.subarray(0, read).toString("utf8");
}

function readHolder(fd: number): Holder | null {
  try {
    const parsed = Holder.safeParse(JSON.parse(readText(fd)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function writeText(fd: number, text: string): void {
  ftruncateSync(fd, 0);
  writeSync(fd, text, 0);
}

function waitInfo(h: Holder | null) {
  return h === null ? null : { pid: h.pid, label: h.label ?? null, acquiredAt: h.acquired_at };
}

function heldError(path: string, holder: Holder | null, waitedMs: number): LockError {
  return {
    kind: "held",
    path,
    holderPid: holder?.pid ?? 0,
    holderLabel: holder?.label ?? null,
    holderSinceMs: holder?.acquired_at ?? null,
    waitedMs,
  };
}

/**
 * Takes an exclusive file lock. A held lock is waited for up to `timeoutMs` of the
 * injected clock, polling every `pollMs`, then refused with a typed error.
 *
 * Ownership is an OS lock (flock) on the lock file, never the file's existence or its
 * contents, so there is no check-then-remove step for two processes to race on: the
 * kernel grants the lock to one process at a time and releases it when the holder dies.
 * The file is never deleted (a waiter may already have it open). The holder writes its
 * record into the file and clears it on release, so a record found by the next holder
 * means the previous one died holding the lock: that acquire reports `reclaimed`.
 */
export async function acquireLock(
  path: string,
  options: LockOptions,
  deps: LockDeps,
): Promise<Result<Lock, LockError>> {
  const parsed = LockOptions.safeParse(options);
  if (!parsed.success) {
    return err({ kind: "invalid-options", problems: z.prettifyError(parsed.error) });
  }
  const { timeoutMs, pollMs, followHolder } = parsed.data;
  const { clock } = deps;
  const started = clock.now();
  const me: Holder = {
    pid: deps.pid ?? process.pid,
    token: crypto.randomUUID(),
    acquired_at: started,
    ...(deps.label === undefined ? {} : { label: deps.label }),
    ...(deps.limitMs === undefined ? {} : { limit_ms: Math.ceil(deps.limitMs) }),
  };
  // How long this wait may last: the holder's own limit while its record has one, else the
  // waiter's bound; never more than the cap.
  const boundOf = (holder: Holder | null): number => {
    if (followHolder === undefined) return timeoutMs;
    const own =
      holder?.limit_ms === undefined
        ? timeoutMs
        : holder.acquired_at + holder.limit_ms + followHolder.graceMs - started;
    return Math.min(followHolder.capMs, own);
  };
  let waiting = false;
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT, 0o644);
  try {
    for (;;) {
      if (flock(fd, LOCK_EX | LOCK_NB) === 0) {
        const reclaimed = readText(fd).length > 0;
        // The bound of the holder starts when it really holds the lock, not when it began to ask.
        me.acquired_at = clock.now();
        writeText(fd, JSON.stringify(me));
        return ok({ path, reclaimed, ...ownership(fd, path, me.token) });
      }
      if (!waiting) {
        waiting = true;
        deps.onWait?.(waitInfo(readHolder(fd)));
      }
      const waited = clock.now() - started;
      const holder = readHolder(fd);
      const bound = boundOf(holder);
      if (waited >= bound) {
        const held = heldError(path, holder, waited);
        closeSync(fd);
        return err(held);
      }
      await clock.sleep(Math.min(pollMs, bound - waited));
    }
  } catch (e) {
    closeSync(fd);
    throw e;
  }
}

/** Clears the record, then drops the OS lock. A second call does nothing. */
function ownership(fd: number, path: string, token: string): Pick<Lock, "owns" | "release"> {
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try {
      ftruncateSync(fd, 0);
      flock(fd, LOCK_UN);
    } finally {
      closeSync(fd);
    }
  };
  const owns = () => {
    if (released) return false;
    try {
      const bound = fstatSync(fd);
      const named = statSync(path);
      return bound.dev === named.dev && bound.ino === named.ino && readHolder(fd)?.token === token;
    } catch {
      return false;
    }
  };
  return { owns, release };
}
