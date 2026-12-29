import { readFileSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Store } from "../core/store.ts";
import type { Transport } from "../remote/transport.ts";

const GIB = 1024 ** 3;

export type DiskReading = { readonly percent: number; readonly availableBytes: number };
type DiskThresholds = {
  readonly warning_free_gib?: number | undefined;
  readonly critical_free_gib?: number | undefined;
};

export function diskThresholds(config: DiskThresholds | undefined) {
  return {
    warningBytes: (config?.warning_free_gib ?? 30) * GIB,
    criticalBytes: (config?.critical_free_gib ?? 15) * GIB,
  };
}

/**
 * The critical free-space line of the disk check, in bytes, and the free bytes of the file
 * system of `path` (`read` is a test seam). `paused` is true when the free space is under the
 * line: no write is safe then. An unreadable disk is not paused.
 */
export function diskPause(
  path: string,
  config: DiskThresholds | undefined,
  read: (path: string) => number | null = (p) => readHostDisk(p)?.availableBytes ?? null,
): { readonly paused: boolean; readonly free: number | null; readonly criticalBytes: number } {
  const { criticalBytes } = diskThresholds(config);
  const free = read(path);
  return { paused: free !== null && free < criticalBytes, free, criticalBytes };
}

const InstalledDiskBudget = z.object({
  warningBytes: z.number().int().positive(),
  criticalBytes: z.number().int().positive(),
  cacheKeepGb: z.number().int().positive(),
});

export type DiskBudget = z.infer<typeof InstalledDiskBudget>;

export function diskBudget(
  config?: DiskThresholds & { docker_cache_keep_gb?: number | undefined },
) {
  return { ...diskThresholds(config), cacheKeepGb: config?.docker_cache_keep_gb ?? 5 };
}

export function installedDiskBudget(home: string): DiskBudget | undefined {
  try {
    const budget = InstalledDiskBudget.safeParse(
      JSON.parse(readFileSync(join(home, "disk-budget.json"), "utf8")),
    );
    if (budget.success && budget.data.warningBytes >= budget.data.criticalBytes) return budget.data;
  } catch {
    return undefined;
  }
}

/** The event that holds the last disk reading of a worker. */
export const DISK_READ_EVENT = "machine.disk-read";

/** The command that prints the used percent of the root file system. */
export const DISK_COMMAND: readonly string[] = ["df", "-B1", "--output=pcent,avail", "/"];

export function parseDiskReading(stdout: string): DiskReading | null {
  const row = stdout.trim().split("\n").at(-1);
  const match = /^\s*(\d{1,3})%\s+(\d+)\s*$/.exec(row ?? "");
  if (match === null) return null;
  const percent = Number(match[1]);
  const availableBytes = Number(match[2]);
  return percent <= 100 && Number.isSafeInteger(availableBytes)
    ? { percent, availableBytes }
    : null;
}

/** The percent in the output of `df --output=pcent /`, or null when it has none. */
export function parseDiskPercent(stdout: string): number | null {
  const m = /^\s*(\d{1,3})%\s*$/m.exec(stdout);
  if (m?.[1] === undefined) return null;
  const n = Number(m[1]);
  return n <= 100 ? n : null;
}

/** The last disk reading of a worker in percent, or null when it has none. */
export function lastDiskReading(store: Store, machine: string): number | null {
  const e = store.eventWhere(DISK_READ_EVENT, { machine }, "newest");
  const p = e?.data.percent;
  return typeof p === "number" ? p : null;
}

/** The disk use of the file system that holds `path`, or null when it cannot be read. */
export function readHostDisk(path: string): DiskReading | null {
  try {
    const fs = statfsSync(path);
    if (fs.blocks === 0) return null;
    const used = fs.blocks - fs.bfree;
    return {
      percent: Math.min(100, Math.ceil((used * 100) / (used + fs.bavail))),
      availableBytes: fs.bavail * fs.bsize,
    };
  } catch {
    return null;
  }
}

/** True when a reading is critical: its free bytes are under the critical line. */
export function isDiskCritical(
  reading: DiskReading | { readonly percent: number; readonly availableBytes?: number },
  config: DiskThresholds | undefined,
): boolean {
  const { criticalBytes } = diskThresholds(config);
  return reading.availableBytes !== undefined && reading.availableBytes < criticalBytes;
}

/** The root disk of the worker `alias` as the tick reads it, or null when the read fails. */
export async function readWorkerDisk(
  transport: Transport,
  alias: string,
): Promise<DiskReading | null> {
  const res = await transport.exec(alias, DISK_COMMAND, { timeoutMs: 10_000 });
  return res.ok && res.value.exitCode === 0 ? parseDiskReading(res.value.stdout) : null;
}

/**
 * Stores the reading as `machine.disk-read` when its percent, free bytes or critical state
 * differs from the newest one. `stateOnly` stores only a change of the critical state.
 */
export function recordDiskReading(
  store: Pick<Store, "eventWhere" | "appendEvent">,
  machine: string,
  percent: number,
  availableBytes: number | undefined,
  critical: boolean,
  stateOnly = false,
): void {
  const previous = store.eventWhere(DISK_READ_EVENT, { machine }, "newest")?.data;
  // HQ's own free bytes drift on every read: only a change of the critical state is stored.
  const changed = stateOnly
    ? previous === undefined || previous.critical !== critical
    : previous?.percent !== percent ||
      previous.available_bytes !== (availableBytes ?? null) ||
      previous.critical !== critical;
  if (changed)
    store.appendEvent(DISK_READ_EVENT, {
      machine,
      percent,
      available_bytes: availableBytes ?? null,
      critical,
    });
}
