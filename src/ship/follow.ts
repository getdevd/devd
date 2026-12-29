import type { Clock } from "../core/clock.ts";
import type { ShipOutcome } from "./ship.ts";

/** Pause between two ci-pending steps of `--follow`. */
const FOLLOW_WAIT_MS = 15_000;
/** `--follow` gives up when one ci-pending outcome has repeated this long. */
const FOLLOW_LIMIT_MS = 20 * 60_000;

/** Waits before the first and the second retry of a `timed-out` refusal. */
const TIMED_OUT_WAITS_MS: readonly number[] = [60_000, 120_000];

const isTimedOut = (o: ShipOutcome) => o.kind === "refused" && o.reason.startsWith("timed-out");

/**
 * Repeats `step` until merged, refused, rebased, or the same ci-pending lasts too long.
 * A `timed-out` refusal is retried twice, after 60 s and then 120 s; any other outcome
 * resets that count.
 */
export async function followShip(
  step: () => Promise<ShipOutcome>,
  clock: Clock,
): Promise<ShipOutcome> {
  let outcome = await step();
  let waitingSince = clock.now();
  let waitingOn = "";
  let retries = 0;
  while (
    outcome.kind === "pr-open" ||
    outcome.kind === "ci-pending" ||
    (isTimedOut(outcome) && retries < TIMED_OUT_WAITS_MS.length)
  ) {
    if (isTimedOut(outcome)) {
      await clock.sleep(TIMED_OUT_WAITS_MS[retries] ?? 0);
      retries += 1;
      outcome = await step();
      continue;
    }
    retries = 0;
    if (outcome.kind === "ci-pending") {
      const waiting = outcome.waiting.join("\n");
      if (waiting !== waitingOn) {
        waitingOn = waiting;
        waitingSince = clock.now();
      } else if (clock.now() - waitingSince >= FOLLOW_LIMIT_MS) break;
      await clock.sleep(FOLLOW_WAIT_MS);
    }
    outcome = await step();
  }
  return outcome;
}
