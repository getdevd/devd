import type { Result } from "../../src/core/result.ts";
import type { RunDeps, RunError, RunOutput, RunRequest } from "../../src/core/run.ts";

/**
 * The one bound for a child that runs the test gate's script. A host under gate load
 * (load 8 to 14) can take about 4 s for a run that takes under 1 s alone, so 3 s was too
 * short. A child that is still alive at this bound is hung, and the helper fails it.
 */
export const GATE_RUN_BOUND_MS = 20_000;

/** The shape of run(): the unit test hands in a fake, the integration helper hands in run(). */
export type Start = (input: RunRequest, deps: RunDeps) => Promise<Result<RunOutput, RunError>>;

/**
 * Starts a child with the fixed bound. A child that is still running at the bound is
 * killed by `start`, and the call rejects: a real hang still fails. The caller cannot
 * choose a longer bound.
 */
export async function boundedRun(
  req: Omit<RunRequest, "timeoutMs">,
  start: Start,
  deps: RunDeps,
): Promise<RunOutput> {
  // hygiene-allow no-timeout: the timeout is the fixed bound set on this line.
  const res = await start({ ...req, timeoutMs: GATE_RUN_BOUND_MS }, deps);
  if (!res.ok) throw new Error(`could not start ${req.cmd}: ${res.error.kind}`);
  if (res.value.timedOut) {
    throw new Error(`${req.cmd} was still running at the ${GATE_RUN_BOUND_MS} ms bound`);
  }
  return res.value;
}
