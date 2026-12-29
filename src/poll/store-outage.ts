import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

/**
 * The polls in a row that could not open the store. The store cannot hold this count, so a small
 * file in the devd home does. The poll that opens the store again reads it and clears it.
 */
const Outage = z.strictObject({
  polls: z.number().int().positive(),
  first_at: z.number().int().nonnegative(),
  last_at: z.number().int().nonnegative(),
});
export type StoreOutage = z.infer<typeof Outage>;

const outagePath = (home: string): string => join(home, "store-outage.json");

/** The recorded outage, or null when there is none or the file does not parse. */
export function readStoreOutage(home: string): StoreOutage | null {
  try {
    const parsed = Outage.safeParse(JSON.parse(readFileSync(outagePath(home), "utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Records one more poll that could not open the store. A file that cannot be written is ignored. */
export function noteStoreOpenFailed(home: string, now: number): void {
  const before = readStoreOutage(home);
  const next: StoreOutage = {
    polls: (before?.polls ?? 0) + 1,
    first_at: before?.first_at ?? now,
    last_at: now,
  };
  try {
    const file = outagePath(home);
    mkdirSync(dirname(file), { recursive: true });
    const temp = `${file}.tmp-${process.pid}`;
    writeFileSync(temp, `${JSON.stringify(next)}\n`, { mode: 0o600 });
    renameSync(temp, file);
  } catch {
    // The poll is already failing; a count that cannot be kept only delays the incident.
  }
}

/** Forgets the outage: the store opened and the incident was judged, or the split is off. */
export function clearStoreOutage(home: string): void {
  rmSync(outagePath(home), { force: true });
}
