import type { Clock } from "../../src/core/clock.ts";
import { MemoryLogger } from "../../src/core/log.ts";
import { type RunOutput, type RunRequest, run } from "../../src/core/run.ts";
import { recordChild } from "./env.ts";
import { boundedRun } from "./gate-bound.ts";
import { realClock } from "./race.ts";

/** Runs a real child under the gate-run bound (see gate-bound.ts); a hung child rejects. */
export function execBounded(
  req: Omit<RunRequest, "timeoutMs">,
  clock: Clock = realClock,
  onSpawn: (pid: number) => void = recordChild,
  signal?: AbortSignal,
): Promise<RunOutput> {
  return boundedRun(req, run, {
    clock,
    logger: new MemoryLogger(clock),
    onSpawn,
    ...(signal === undefined ? {} : { signal }),
  });
}
