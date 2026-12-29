/** The calls to one store method in this process, and their wall time. */
export type StoreCallTime = { calls: number; total_ms: number; max_ms: number };

const times = new Map<string, StoreCallTime>();

/** The time spent in each store method since the process started, by method name. */
export function storeCallTimes(): ReadonlyMap<string, StoreCallTime> {
  return times;
}

function record(method: string, ms: number): void {
  const t = times.get(method);
  if (t === undefined) times.set(method, { calls: 1, total_ms: ms, max_ms: ms });
  else {
    t.calls += 1;
    t.total_ms += ms;
    t.max_ms = Math.max(t.max_ms, ms);
  }
}

/** Reads the clock, or null when it throws: timing must never stop a store call. */
function read(now: () => number): number | null {
  try {
    return now();
  } catch {
    return null;
  }
}

/** Records a call that started at `start`. The timing table is best effort. */
function finish(method: string, start: number, now: () => number): void {
  const end = read(now);
  if (end === null) return;
  try {
    record(method, end - start);
  } catch {
    // A failed record never changes the call's result or error.
  }
}

/** Timed methods that are running now. Only the outermost one is recorded. */
let depth = 0;

/**
 * Replaces each method of `proto` with one that adds its wall time to `storeCallTimes`.
 * The method still runs with the same `this`, so private fields and `instanceof` work, and
 * a function an instance holds itself (a test spy, a replaced method) still shadows it.
 * Only the outermost timed call is recorded, so a method's calls to other methods are not
 * counted again. A call is timed until it returns or throws: for an async method, that is
 * only until its promise is returned, and the promise is not awaited. `now` is
 * a monotonic millisecond clock. A clock or record failure skips the timing of that call
 * and never changes its result or error.
 */
export function timeMethods(proto: object, now: () => number = () => performance.now()): void {
  for (const name of Object.getOwnPropertyNames(proto)) {
    if (name === "constructor") continue;
    const desc = Object.getOwnPropertyDescriptor(proto, name);
    const method: unknown = desc?.value;
    if (desc === undefined || typeof method !== "function") continue;
    const timed = function (this: unknown, ...args: unknown[]): unknown {
      // The guard covers the clock reads too, so a clock that calls a timed method is not
      // timed again.
      const outermost = depth === 0;
      depth += 1;
      try {
        const start = outermost ? read(now) : null;
        try {
          return Reflect.apply(method, this, args);
        } finally {
          if (start !== null) finish(name, start, now);
        }
      } finally {
        depth -= 1;
      }
    };
    Object.defineProperty(proto, name, { ...desc, value: timed });
  }
}
