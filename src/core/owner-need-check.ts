import type { Clock } from "./clock.ts";
import { MemoryLogger } from "./log.ts";
import type { Result } from "./result.ts";
import { type RunDeps, type RunError, type RunOutput, type RunRequest, run } from "./run.ts";

/** The time a need's check may run. */
const CHECK_LIMIT_MS = 30_000;

/** The deadline of one call that runs a check: the limit of the command and time for the start. */
export const CHECK_CALL_MS = CHECK_LIMIT_MS + 15_000;

/** How a check ended: its exit code (null when it did not exit), and whether the limit stopped it. */
export type CheckOutcome = { readonly exit: number | null; readonly timedOut: boolean };

/** Runs a process; the default is `run`. A test passes its own. */
export type CheckExec = (req: RunRequest, deps: RunDeps) => Promise<Result<RunOutput, RunError>>;

/** Runs a need's check on this machine: `sh -c`, as the user of devd, no input, 30 second limit. */
export async function runCheck(
  command: string,
  clock: Clock,
  exec: CheckExec = run,
): Promise<CheckOutcome> {
  const res = await exec(
    { cmd: "sh", args: ["-c", command], purpose: "owner-need-check", timeoutMs: CHECK_LIMIT_MS },
    { clock, logger: new MemoryLogger(clock) },
  );
  return res.ok
    ? { exit: res.value.exitCode, timedOut: res.value.timedOut }
    : { exit: null, timedOut: false };
}
