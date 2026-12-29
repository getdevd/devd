import type { Store } from "../core/store.ts";
import { DISK_READ_EVENT } from "./disk.ts";

/** The event that holds the last load reading of a machine. */
export const LOAD_READ_EVENT = "machine.load-read";
/** The event that records that a job waits, and why; `reason: null` ends the wait. */
export const JOB_DEFERRED_EVENT = "job.deferred";

/** The jobs that devd starts and that pass the gate. */
export type JobKind = "engineer" | "verifier" | "verify" | "release";

/** `ok`, or the one reason a job waits: the disk of the machine is full, or its load is high. */
export type GateResult =
  | { readonly result: "ok" }
  | { readonly result: "defer"; readonly reason: "disk" | "load" };

/** True when the 1-minute load is strictly above the core count. */
export function loadOver(load: { readonly load1: number; readonly cores: number }): boolean {
  return load.load1 > load.cores;
}

/**
 * The one resource check of every job that devd starts, from the newest disk reading and the
 * newest load reading of the machine. A disk is full when the reading says critical (under the
 * critical free-space line); a machine is loaded when its 1-minute load is above its core count.
 * A machine with no reading is not held back. Reads the store only.
 */
export function resourceGate(store: Store, machine: string, _job: JobKind): GateResult {
  const disk = store.eventWhere(DISK_READ_EVENT, { machine }, "newest")?.data;
  if (disk?.critical === true) return { result: "defer", reason: "disk" };
  const load = store.eventWhere(LOAD_READ_EVENT, { machine }, "newest")?.data;
  if (
    typeof load?.load1 === "number" &&
    typeof load.cores === "number" &&
    loadOver({ load1: load.load1, cores: load.cores })
  )
    return { result: "defer", reason: "load" };
  return { result: "ok" };
}

/** The machines of `machines` that the gate holds back for a full disk. */
export function diskFullMachines(store: Store, machines: readonly string[]): ReadonlySet<string> {
  return new Set(
    machines.filter((m) => {
      const g = resourceGate(store, m, "engineer");
      return g.result === "defer" && g.reason === "disk";
    }),
  );
}
