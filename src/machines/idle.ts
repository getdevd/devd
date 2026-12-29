import type { Store } from "../core/store.ts";
import type { WorkerClient } from "../remote/worker.ts";

export type IdleDeps = {
  readonly store: Pick<Store, "runningSessions" | "activeSpawnIntents"> & {
    /** The sessions in a stuck period; absent means none. */
    readonly stuckSessionIds?: Store["stuckSessionIds"];
  };
  /** Only `live` and `status` are called. */
  readonly worker: Pick<WorkerClient, "live" | "status">;
  /** The load per core at which a machine counts as busy (`sweep.load_fraction`). Default 0.25. */
  readonly loadFraction?: number | undefined;
};

/** The default for `sweep.load_fraction`. */
const DEFAULT_LOAD_FRACTION = 0.25;

/**
 * What each of the four busy sources found. The machine is idle only when every list is
 * empty and `worker_error` is null.
 */
export type IdleEvidence = {
  /** (a) Session ids of the HQ rows on the machine that are not `gone`. */
  readonly hq_rows: string[];
  /** (b) Session ids the worker's own list names: every devd session on every tmux socket, and every process that carries a session id. */
  readonly worker_sessions: string[];
  /** (b) Why the worker's list could not be read: a failed call, no answer, a timeout or a bad reply. */
  readonly worker_error: string | null;
  /** (b) The class of that failure: the error class name of a throw, or the kind of the failed call. */
  readonly worker_error_class?: string;
  /** (c) Spawns that have chosen the machine and have not yet written their row. */
  readonly spawns_in_flight: string[];
  /** (d) Session ids of rows whose session did not answer a status call. */
  readonly stale_rows: string[];
  /** (e) Agent processes outside every devd 1.5 session. */
  readonly foreign: { pid: number; command: string }[];
  /** (e) The 1-minute load and the cores, when the load is at or above the limit. */
  readonly load_busy: { load1: number; cores: number } | null;
};

export type MachineIdle = { readonly idle: boolean; readonly evidence: IdleEvidence };

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The worker's list of session ids, or why it gave none. */
type Listed = {
  ids: string[];
  error: string | null;
  errorClass: string | null;
  foreign: IdleEvidence["foreign"];
  load_busy: IdleEvidence["load_busy"];
};

async function workerSessions(d: IdleDeps, alias: string): Promise<Listed> {
  const none = { ids: [], foreign: [], load_busy: null };
  const failed = (errorClass: string, error: string) => ({ ...none, error, errorClass });
  let live: Awaited<ReturnType<IdleDeps["worker"]["live"]>>;
  try {
    live = await d.worker.live(alias);
  } catch (e) {
    return failed(e instanceof Error ? e.name : "Error", `no answer: ${errorText(e)}`);
  }
  if (!live.ok) return failed(live.error.kind, live.error.detail);
  if (live.value.result === "failed") return failed("failed", live.value.reason);
  const { load1, cores } = live.value;
  const limit = (d.loadFraction ?? DEFAULT_LOAD_FRACTION) * cores;
  return {
    ids: live.value.sessions.map((s) => s.session_id),
    error: null,
    errorClass: null,
    foreign: live.value.foreign,
    load_busy: load1 >= limit ? { load1, cores } : null,
  };
}

/** Whether a row's session answered its status call, whatever the answer was. */
async function answers(d: IdleDeps, alias: string, id: string): Promise<boolean> {
  try {
    return (await d.worker.status(alias, id)).ok;
  } catch {
    return false;
  }
}

/**
 * The one answer to "is this machine idle". Four sources are each enough alone to say busy:
 * (a) an HQ row on the machine that is not `gone`; (b) a session in the worker's own list,
 * or a list that cannot be read; (c) a spawn that has chosen the machine and not yet written
 * its row; (d) a row whose session does not answer a status call. No answer, an ssh
 * failure and a timeout all count as busy. Idle needs all four to say empty.
 */
export async function machineIdle(d: IdleDeps, alias: string): Promise<MachineIdle> {
  // A stuck devd Engineer session is no work; only a session of the tick's own stuck rule is skipped.
  const stuck = d.store.stuckSessionIds?.() ?? new Set<string>();
  const rows = d.store.runningSessions().filter((r) => r.machine === alias);
  const spawns = d.store.activeSpawnIntents(alias);
  const [worker, answered] = await Promise.all([
    workerSessions(d, alias),
    Promise.all(rows.map((r) => answers(d, alias, r.session_id))),
  ]);
  const evidence: IdleEvidence = {
    hq_rows: rows
      .filter((_, i) => answered[i])
      .map((r) => r.session_id)
      .filter((id) => !stuck.has(id)),
    worker_sessions: worker.ids.filter((id) => !stuck.has(id)),
    worker_error: worker.error,
    ...(worker.errorClass === null ? {} : { worker_error_class: worker.errorClass }),
    spawns_in_flight: spawns,
    stale_rows: rows.filter((_, i) => !answered[i]).map((r) => r.session_id),
    foreign: worker.foreign,
    load_busy: worker.load_busy,
  };
  const idle =
    evidence.hq_rows.length === 0 &&
    evidence.worker_sessions.length === 0 &&
    evidence.worker_error === null &&
    evidence.spawns_in_flight.length === 0 &&
    evidence.stale_rows.length === 0 &&
    evidence.foreign.length === 0 &&
    evidence.load_busy === null;
  return { idle, evidence };
}

/** One line that says why a machine is busy, for a warning. */
export function describeBusy(e: IdleEvidence): string {
  const parts: string[] = [];
  if (e.hq_rows.length > 0) parts.push(`HQ rows ${e.hq_rows.join(", ")}`);
  if (e.worker_sessions.length > 0) parts.push(`worker sessions ${e.worker_sessions.join(", ")}`);
  if (e.worker_error !== null) parts.push(`could not list its sessions: ${e.worker_error}`);
  if (e.spawns_in_flight.length > 0)
    parts.push(`spawns in flight ${e.spawns_in_flight.join(", ")}`);
  if (e.stale_rows.length > 0) parts.push(`rows that did not answer ${e.stale_rows.join(", ")}`);
  const outside = describeOutside(e);
  if (outside !== "") parts.push(outside);
  return parts.join("; ");
}

/** The part of `describeBusy` about work outside devd 1.5; empty when there is none. */
export function describeOutside(e: IdleEvidence): string {
  if (e.foreign.length > 0) return `busy outside devd: ${e.foreign.length} agent process(es)`;
  if (e.load_busy !== null)
    return `busy outside devd: load ${e.load_busy.load1} on ${e.load_busy.cores} cores`;
  return "";
}
