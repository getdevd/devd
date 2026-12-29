import { clearAlarm, sendAlarm } from "../core/alarm.ts";
import type { Store } from "../core/store.ts";

/** GiB free on the filesystem of the devd home below which the owner is told. */
export const LOW_DISK_GIB = 5;

export type DiskCheckDeps = {
  readonly store: Store;
  /** The devd home; its filesystem is the one read. */
  readonly home: string;
  readonly freeDiskBytes: (path: string) => number | null;
  readonly warn: (line: string) => void;
};

/**
 * Tells the owner once when the disk of the devd home has less than `LOW_DISK_GIB` free, and
 * ends the alarm without a tell at a good reading, so a new fall tells again. A reading that is not a number of bytes is a warning and changes nothing.
 */
export function checkDisk(deps: DiskCheckDeps): void {
  const { store, home } = deps;
  let free: number | null;
  try {
    free = deps.freeDiskBytes(home);
  } catch {
    free = null;
  }
  if (free === null || !Number.isFinite(free) || free < 0) {
    deps.warn(`disk check: the free space of the filesystem that holds ${home} could not be read`);
    return;
  }
  const gib = free / 2 ** 30;
  const shown = Math.floor(gib * 10) / 10;
  if (gib >= LOW_DISK_GIB) {
    clearAlarm(store, "disk-low", "hq");
    return;
  }
  // The state is `low` while the disk is low: one message, and another after a good reading.
  sendAlarm(
    store,
    { kind: "disk-low", subject: "hq", state: "low" },
    {
      kind: "disk-low",
      type: "message",
      from: "poll",
      to: "owner",
      text: `BLOCKED: devd disk is low: the filesystem of the devd home has ${shown.toFixed(1)} GiB free, under ${LOW_DISK_GIB} GiB; free disk space on this machine`,
      class: "BLOCKED",
      owner_must_clear: true,
    },
  );
}
