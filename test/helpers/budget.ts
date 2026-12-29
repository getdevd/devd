/** The longest one test-side git child may take (the helpers' `timeoutMs`). */
const GIT_CHILD_MS = 60_000;
/** Tear-down of a test's temp directories, stray processes and stores. */
const CLEANUP_MS = 10_000;

/** The whole integration tier, in ms: the "integration tier N s" line of scripts/test-run.sh. */
export const TIER_MS = 130_000;

/**
 * A test's time budget from its worst case: `git` real git children in a row, each up
 * to GIT_CHILD_MS, plus `calls` calls of a command that each end within `callMs`, plus
 * cleanup. Capped at the tier total, because a test timeout past the tier can never
 * fire: the supervisor kills first. An idle machine takes about a second; the budget covers a stalled child.
 */
export function budget(w: { git: number; calls?: number; callMs?: number }): number {
  const sum = w.git * GIT_CHILD_MS + (w.calls ?? 0) * (w.callMs ?? 0) + CLEANUP_MS;
  return Math.min(sum, TIER_MS);
}

/**
 * The time a test child may take to start and finish its first call, under CPU load.
 * A slow start is not a failure; a child that hangs is still stopped at this bound.
 */
export const CHILD_START_HEADROOM_MS = 10_000;

/**
 * Waits on `clock` until `started()` is true, polling every `pollMs`. Returns true
 * when the child started within CHILD_START_HEADROOM_MS, false when that time ends.
 */
export async function waitForChildStart(
  clock: { now(): number; sleep(ms: number): Promise<void> },
  started: () => boolean,
  pollMs = 100,
): Promise<boolean> {
  const deadline = clock.now() + CHILD_START_HEADROOM_MS;
  while (!started()) {
    if (clock.now() >= deadline) return false;
    await clock.sleep(Math.min(pollMs, deadline - clock.now()));
  }
  return true;
}
