import { type Clock, systemClock } from "./clock.ts";

type Within<T> = { readonly done: true; readonly value: T } | { readonly done: false };

/**
 * A wall-clock budget for one call, measured on the monotonic clock. It is never read
 * from an injected Clock: a fake clock moves only when a test moves it, so it could
 * not bound how long a call really takes.
 */
export type Deadline = {
  remainingMs(): number;
  expired(): boolean;
  /** The value of `work`, or `{ done: false }` when the deadline passes first. */
  within<T>(work: Promise<T>): Promise<Within<T>>;
  /** Real time, for waits (such as a lock poll) that must count against the deadline. */
  readonly clock: Clock;
  /** The budget the deadline was made with. */
  readonly totalMs: number;
  /** Moves the end later by `ms`: time spent waiting that the budget must not pay for. */
  extend(ms: number): void;
  /** A new deadline of the same kind and the same budget, starting now. */
  renew(): Deadline;
};

export function startDeadline(ms: number): Deadline {
  let end = performance.now() + ms;
  const remainingMs = () => Math.max(0, Math.ceil(end - performance.now()));
  return {
    remainingMs,
    expired: () => remainingMs() === 0,
    clock: systemClock,
    totalMs: ms,
    extend: (more) => {
      end += more;
    },
    renew: () => startDeadline(ms),
    within: async <T>(work: Promise<T>): Promise<Within<T>> => {
      let handle: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<Within<T>>((resolve) => {
        handle = setTimeout(() => resolve({ done: false }), remainingMs());
      });
      const finished = work.then((value): Within<T> => ({ done: true, value }));
      try {
        return await Promise.race([finished, late]);
      } finally {
        clearTimeout(handle);
      }
    },
  };
}

/**
 * A budget counted on an injected Clock, for code whose waits (sleeps, polls) the clock
 * also moves. Unlike `startDeadline`, a fake clock drives it, so tests can run it
 * without real waiting.
 */
export function clockDeadline(clock: Clock, ms: number): Deadline {
  let end = clock.now() + ms;
  const remainingMs = () => Math.max(0, end - clock.now());
  return {
    remainingMs,
    expired: () => remainingMs() === 0,
    clock,
    totalMs: ms,
    extend: (more) => {
      end += more;
    },
    renew: () => clockDeadline(clock, ms),
    within: async <T>(work: Promise<T>): Promise<Within<T>> => {
      let cancel: (() => void) | undefined;
      const late = new Promise<Within<T>>((resolve) => {
        cancel = clock.timer(remainingMs(), () => resolve({ done: false }));
      });
      const finished = work.then((value): Within<T> => ({ done: true, value }));
      try {
        return await Promise.race([finished, late]);
      } finally {
        cancel?.();
      }
    },
  };
}

/**
 * Runs `work` for at most `ms` of the clock's time. When it is late, `signal` aborts and
 * this waits for `work` to finish before it returns `{ done: false }`, so the caller never
 * moves on while the late work (a child being killed and reaped) is still running. Work
 * that does not end after an abort holds this call: it must honour the signal.
 */
export async function settleWithin<T>(
  clock: Clock,
  ms: number,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<Within<T>> {
  const abort = new AbortController();
  const pending = work(abort.signal);
  const res = await clockDeadline(clock, ms).within(pending);
  if (res.done) return res;
  abort.abort();
  await pending.catch(() => undefined);
  return { done: false };
}
