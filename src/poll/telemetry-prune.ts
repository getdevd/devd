import type { Logger } from "../core/log.ts";
import type { Store } from "../core/store.ts";

/** The most stored telemetry events one batch deletes, in one transaction. */
const TELEMETRY_PRUNE_BATCH = 2_000;

/** The most batches one poll deletes. */
const TELEMETRY_PRUNE_BATCHES = 10;

/** The pause after each batch, so other writers can take the write lock. */
const TELEMETRY_PRUNE_PAUSE_MS = 150;

export type TelemetryPruneDeps = {
  readonly store: Pick<Store, "deleteTelemetryEvents">;
  readonly logger: Logger;
  readonly warn: (line: string) => void;
  /** Waits `ms`; the poll passes its clock's sleep. */
  readonly pause: (ms: number) => Promise<void>;
};

/**
 * Deletes the stored `tick.timing` and `machine.busy` events, oldest first, in batches. A
 * batch that fails (the write lock was not free within the busy timeout, or another error)
 * ends the prune for this poll with a warning; the batches already committed stay. Logs
 * `telemetry_prune` with the count committed when it is more than zero. Returns that count.
 */
export async function pruneTelemetry(d: TelemetryPruneDeps): Promise<number> {
  let deleted = 0;
  for (let i = 0; i < TELEMETRY_PRUNE_BATCHES; i++) {
    let n: number;
    try {
      n = d.store.deleteTelemetryEvents(TELEMETRY_PRUNE_BATCH);
    } catch (e) {
      d.warn(
        `telemetry prune: stopped after ${deleted} rows: ${e instanceof Error ? e.message : String(e)}`,
      );
      break;
    }
    deleted += n;
    if (n < TELEMETRY_PRUNE_BATCH) break;
    await d.pause(TELEMETRY_PRUNE_PAUSE_MS);
  }
  if (deleted > 0) d.logger.log({ kind: "telemetry_prune", deleted });
  return deleted;
}
