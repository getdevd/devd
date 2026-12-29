import type { Clock } from "../core/clock.ts";
import { clockDeadline, type Deadline } from "../core/deadline.ts";

/**
 * How long one session's reads may take in a scan. It is below HQ's 30 s call timeout, so a
 * session that hangs fails alone and the call still returns the reads of the others.
 */
export const SCAN_SESSION_DEADLINE_MS = 20_000;

/** Why a session whose reads passed the deadline has no reads. */
export const SCAN_LATE_REASON = `the reads of the session did not end within ${SCAN_SESSION_DEADLINE_MS / 1000} s`;

/** The time a read may take, so it ends by its caller's deadline. Without it, the runner's own. */
export type ReadLimit = { readonly timeoutMs: number };

/**
 * One read of a session: `read` is given what is left of the deadline and is true when the
 * next read follows; `late` records this read as failed when the deadline passes during it.
 */
export type ScanStep = {
  readonly read: (limit: ReadLimit) => Promise<boolean>;
  readonly late: () => void;
};

/** One session's reads, in order, and its part of the scan once they stop. */
export type SessionScan<T> = {
  readonly steps: readonly ScanStep[];
  readonly result: () => T;
};

/**
 * Runs the steps in order, each given what is left of the deadline as its timeout, so no
 * child process a read starts outlives the deadline. No step starts after the deadline.
 * `pending` names the step that runs, so the caller knows which read the deadline cut.
 */
async function inOrder(
  steps: readonly ScanStep[],
  deadline: Deadline,
  pending: (step: ScanStep | null) => void,
): Promise<void> {
  for (const step of steps) {
    pending(step);
    const next = await step.read({ timeoutMs: deadline.remainingMs() });
    pending(null);
    if (!next || deadline.expired()) return;
  }
}

/**
 * The scan's part of each session, in the order of `sessions`. The sessions are read side by
 * side, each within its own deadline, so one that hangs delays no other. When the deadline
 * passes during a read, the reads that ended are kept, that read fails as late, and no
 * later read starts.
 */
export function scanEach<S, T>(
  clock: Clock,
  sessions: readonly S[],
  read: (session: S) => SessionScan<T>,
): Promise<T[]> {
  return Promise.all(
    sessions.map(async (session) => {
      const deadline = clockDeadline(clock, SCAN_SESSION_DEADLINE_MS);
      const scan = read(session);
      const cut: { step: ScanStep | null } = { step: null };
      const got = await deadline.within(
        inOrder(scan.steps, deadline, (step) => {
          cut.step = step;
        }),
      );
      // The result is taken now, so a cut read that ends later changes nothing returned.
      if (!got.done) cut.step?.late();
      return scan.result();
    }),
  );
}
