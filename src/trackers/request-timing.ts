import { AsyncLocalStorage } from "node:async_hooks";

/** The requests one tracker method sent to the tracker, and their wall time. */
export type TrackerCallTime = { calls: number; total_ms: number; max_ms: number };

const times = new Map<string, TrackerCallTime>();
const methods = new AsyncLocalStorage<string>();

/** Runs `body` as the tracker method `method`: the requests it sends are counted under that name. */
export const inTrackerMethod = <T>(method: string, body: () => T): T => methods.run(method, body);

/** What a card-list request asks for: closed states in its set, and a changed-since time. */
export type ListMarks = { readonly closed: boolean; readonly since: boolean };
const listMarks = new AsyncLocalStorage<ListMarks>();

/** Runs `body` as a card-list read with these marks; its requests carry them in the log. */
export const inListMarks = <T>(marks: ListMarks, body: () => T): T => listMarks.run(marks, body);

/** The marks of the card-list read that runs now, or undefined outside one. */
export const currentListMarks = (): ListMarks | undefined => listMarks.getStore();

const liveReads = new AsyncLocalStorage<true>();

/**
 * Runs `body` with every single-card read in it sent to the tracker: no answer kept earlier, by
 * the pass or by the shared reads, answers it. The reads that guard a session start, a move to
 * Done or Canceled, or the end of a session of a canceled card use it.
 */
export const liveRead = <T>(body: () => T): T => liveReads.run(true, body);

/** True inside `liveRead`. */
export const isLiveRead = (): boolean => liveReads.getStore() === true;

/** The requests sent so far by each tracker method that ran in `inTrackerMethod`, by method name. */
export function trackerCallTimes(): ReadonlyMap<string, TrackerCallTime> {
  return times;
}

/** Forgets every recorded request, so the next command counts from zero. */
export function resetTrackerCallTimes(): void {
  times.clear();
}

/**
 * Sends one request through `send` and counts it, with its time until the answer or the
 * failure arrived, under the method that runs it. A request outside a method is not counted.
 * A failed record never changes the request.
 */
export async function timedRequest<T>(
  send: () => Promise<T>,
  now: () => number = () => performance.now(),
): Promise<T> {
  const method = methods.getStore();
  if (method === undefined) return send();
  const start = now();
  try {
    return await send();
  } finally {
    try {
      const ms = now() - start;
      const t = times.get(method);
      if (t === undefined) times.set(method, { calls: 1, total_ms: ms, max_ms: ms });
      else {
        t.calls += 1;
        t.total_ms += ms;
        t.max_ms = Math.max(t.max_ms, ms);
      }
    } catch {
      // Timing is best effort.
    }
  }
}
