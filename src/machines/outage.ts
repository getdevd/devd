/** How long a worker must stay silent before its outage is reported. */
export const OUTAGE_REPORT_AFTER_MS = 15 * 60_000;

type Outage = { readonly startMs: number; reported: boolean };

/**
 * Decides when a silent worker is reported to the TL: once per outage, at the first
 * observation at or after `OUTAGE_REPORT_AFTER_MS` of silence. An answer ends the
 * outage, so the next silence is a new outage. The caller passes the time, so the
 * class holds no clock. State is in memory, per machine name.
 */
export class OutageTracker {
  readonly #outages = new Map<string, Outage>();

  observe(
    machine: string,
    answered: boolean,
    nowMs: number,
  ): { report: boolean; silentMs: number } {
    if (answered) {
      this.#outages.delete(machine);
      return { report: false, silentMs: 0 };
    }
    let outage = this.#outages.get(machine);
    if (outage === undefined) {
      outage = { startMs: nowMs, reported: false };
      this.#outages.set(machine, outage);
    }
    // A clock step back counts as no silence and leaves the start where it was.
    const silentMs = Math.max(0, nowMs - outage.startMs);
    if (outage.reported || silentMs < OUTAGE_REPORT_AFTER_MS) return { report: false, silentMs };
    outage.reported = true;
    return { report: true, silentMs };
  }
}
