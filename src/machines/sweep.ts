import type { Clock } from "../core/clock.ts";
import type { Config } from "../core/config.ts";
import { HQ_MACHINE, holdState } from "../core/config.ts";
import type { Logger } from "../core/log.ts";
import type { Result } from "../core/result.ts";
import type { RunDeps, RunError, RunOutput, RunRequest } from "../core/run.ts";
import { type MachinePowerRow, type SessionRow, Store } from "../core/store.ts";
import { type GoneDeps, markGone } from "../sessions/gone-check.ts";
import { isPendingRemoteStart } from "../sessions/ref.ts";
import { stopStrands } from "../sessions/relocate.ts";
import { sessionsLock } from "../sessions/spawn.ts";
import { describeOutside, type IdleEvidence, type MachineIdle, machineIdle } from "./idle.ts";
import { type StopDeps, stopIdleMachine } from "./stop.ts";
import {
  describeProviderError,
  type MachineProvider,
  type PassCloud,
  type ProviderDeps,
  type ProviderError,
  type ProviderFactory,
  type ProviderStatus,
} from "./types.ts";

/** Minutes of continuous idleness before devd stops a machine, when the config sets none. */
export const DEFAULT_IDLE_MINUTES = 30;

/** How long after a start, or a failed stop, a machine is left running. */
const GRACE_MS = 10 * 60_000;

/** What a stop event names as its caller. */
const CALLER = "sweep";

export type SweepDeps = StopDeps & {
  readonly config: Pick<Config, "machines" | "sweep" | "maxEngineers" | "connections">;
  readonly store: StopDeps["store"] &
    Pick<Store, "getMachineStop" | "listSessions" | "markSessionUnreachable"> & {
      readonly listMachinePower?: Store["listMachinePower"];
      readonly deleteMachinePower?: Store["deleteMachinePower"];
      /** The idle time record; absent means the sweep counts no idle time. */
      readonly addIdleInterval?: Store["addIdleInterval"];
      readonly latestIdleEnd?: Store["latestIdleEnd"];
    };
  readonly providers: ProviderFactory;
  /** The cloud states of the pass, read once for every stage; the sweep reads none of its own. */
  readonly cloud?: PassCloud | undefined;
  readonly logger: Logger;
  /** The runner of a machine; without it the sweep marks no session gone. */
  readonly runnerFor?: GoneDeps["runnerFor"];
  /** True once the caller has given up on this sweep; it then makes no stop call. */
  readonly abandoned?: (() => boolean) | undefined;
  readonly exec?:
    | ((req: RunRequest, deps: RunDeps) => Promise<Result<RunOutput, RunError>>)
    | undefined;
};

type Save = (state: MachinePowerRow["state"], idle_since?: number | null) => void;

/** The aliases devd may stop: not `hq`, and with a `provider` block. */
function stoppable(config: SweepDeps["config"]): string[] {
  const machines = config.machines ?? {};
  return Object.keys(machines).filter(
    (alias) => alias !== HQ_MACHINE && machines[alias]?.provider !== undefined,
  );
}

/** Milliseconds of continuous idleness a stop needs. Read at each poll. */
function idleMs(config: SweepDeps["config"]): number {
  return (config.sweep?.idle_minutes ?? DEFAULT_IDLE_MINUTES) * 60_000;
}

/** The longest pause after a busy look. */
const BUSY_PAUSE_MS = 5 * 60_000;

/**
 * True while the last idle look at a machine answered busy a short time ago. The idle time starts
 * only at a look with the answer idle, so no look in the pause can bring a stop closer. The pause
 * is 5 minutes, or a third of `sweep.idle_minutes` when that is shorter.
 */
function inBusyPause(d: SweepDeps, record: MachinePowerRow | null): boolean {
  const at = record?.busy_at ?? null;
  if (at === null) return false;
  const pause = Math.min(BUSY_PAUSE_MS, idleMs(d.config) / 3);
  return d.clock.now() - at < pause;
}

/**
 * The cloud states of every machine with a provider, read once for the pass: the first caller
 * starts one list read and every later caller gets the same answer. A failed read gives an empty
 * map, so each caller then asks for its machine as it did before. With a `store`, the answer for
 * a machine is dropped once its power record differs from the record at the start of the read,
 * so the caller asks for that machine alone.
 */
export function passCloud(
  config: Pick<Config, "machines">,
  providers: ProviderFactory,
  deps: {
    readonly clock: Clock;
    readonly logger: Logger;
    readonly exec?:
      | ((req: RunRequest, deps: RunDeps) => Promise<Result<RunOutput, RunError>>)
      | undefined;
    readonly store?: Pick<Store, "getMachinePower"> | undefined;
  },
): PassCloud {
  let read: Promise<ReadonlyMap<string, ProviderStatus>> | undefined;
  const before = new Map<string, MachinePowerRow | null>();
  const sameRecord = (a: MachinePowerRow | null, b: MachinePowerRow | null): boolean =>
    a?.state === b?.state && a?.changed_at === b?.changed_at;
  const start = () => {
    read ??= readList(config, providers, deps, before);
    return read;
  };
  return async () => {
    const got = await start();
    const store = deps.store;
    if (store === undefined) return got;
    const kept = new Map<string, ProviderStatus>();
    for (const [alias, status] of got)
      if (sameRecord(before.get(alias) ?? null, store.getMachinePower(alias) ?? null))
        kept.set(alias, status);
    return kept;
  };
}

/** The one list read of a pass; it notes each power record at its start and never rejects. */
async function readList(
  config: Pick<Config, "machines">,
  providers: ProviderFactory,
  deps: ProviderDeps & { readonly store?: Pick<Store, "getMachinePower"> | undefined },
  before: Map<string, MachinePowerRow | null>,
): Promise<ReadonlyMap<string, ProviderStatus>> {
  const found = new Map<string, ProviderStatus>();
  const list = providers.statuses;
  const entries = Object.entries(config.machines ?? {}).flatMap(([alias, m]) =>
    alias === HQ_MACHINE || m.provider === undefined ? [] : [{ alias, config: m.provider }],
  );
  if (list === undefined || entries.length === 0) return found;
  for (const e of entries) before.set(e.alias, deps.store?.getMachinePower(e.alias) ?? null);
  try {
    const got = await list(
      entries.map((e) => e.config),
      deps,
    );
    for (const [i, e] of entries.entries()) {
      const status = got[i];
      if (status !== undefined) found.set(e.alias, status);
    }
  } catch {
    // Each caller then asks for its own machine.
  }
  return found;
}

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * One poll of the machines that have a `provider`. First it repairs each power record from
 * what the cloud says. Then it stops each machine that has had no session for
 * `sweep.idle_minutes` (default 30) and has been up for 10 minutes, through `stopIdleMachine` alone. `hq` and a machine with no
 * `provider` are never touched, a machine recorded `stopped` gets no call to the machine
 * itself, and nothing is deleted. Every problem is a `warn` line.
 */
export async function sweepMachines(d: SweepDeps): Promise<void> {
  dropStaleRecords(d);
  const aliases = stoppable(d.config);
  // Fetch independent cloud observations concurrently. Apply them one at a time so
  // machine-stop decisions and session locks keep their existing ordering.
  const deps = { clock: d.clock, logger: d.logger, exec: d.exec };
  const listed = listStatuses(d, aliases, deps);
  const observations = await Promise.all(
    aliases.map(async (alias) => {
      try {
        const seen = d.store.listSessions().filter((row) => row.machine === alias);
        const config = d.config.machines?.[alias]?.provider;
        if (config === undefined) return null;
        const provider = d.providers(config, deps);
        const known = (await listed).get(alias);
        const status: Result<ProviderStatus, ProviderError> =
          known === undefined ? await provider.status() : { ok: true, value: known };
        // The worker read of a running machine starts now, with the reads of the other machines.
        const look = startLook(d, alias, status);
        return { provider, status, seen, look };
      } catch (error) {
        d.warn(`machine ${alias}: not swept: ${errorText(error)}`);
        return null;
      }
    }),
  );
  for (const [index, alias] of aliases.entries()) {
    try {
      const observation = observations[index];
      if (!observation || d.abandoned?.()) continue;
      const { seen } = observation;
      const stopped = await sweepOne(d, alias, seen, observation);
      if (!d.abandoned?.()) await markGoneOn(d, alias, stopped === true, seen);
    } catch (e) {
      d.warn(`machine ${alias}: not swept: ${errorText(e)}`);
    }
  }
}

/** An idle read that started before its machine's power record was used, and that record. */
type Look = { readonly read: Promise<MachineIdle>; readonly record: MachinePowerRow };

/**
 * Starts the idle read of a machine that is running and recorded running; null for any other.
 * The record is the one that was current when the read began, so a change made during the read
 * is seen by the count, as when the read began at the machine's own turn.
 */
function startLook(
  d: SweepDeps,
  alias: string,
  status: Result<ProviderStatus, ProviderError>,
): Look | null {
  if (!status.ok || status.value.state !== "running" || d.abandoned?.()) return null;
  const record = d.store.getMachinePower(alias);
  if (record?.state !== "running" || inBusyPause(d, record)) return null;
  const read = machineIdle(withLimits(d), alias);
  // A read that no one awaits must not end as an unhandled rejection.
  read.catch(() => undefined);
  return { read, record };
}

/**
 * Clears the power record of a machine that is no longer in the config. The sweep never stops
 * such a VM: it may still run, and stopping it is the owner's call. One line names it.
 */
function dropStaleRecords(d: SweepDeps): void {
  if (d.store.listMachinePower === undefined || d.store.deleteMachinePower === undefined) return;
  const configured = d.config.machines ?? {};
  for (const row of d.store.listMachinePower()) {
    if (row.machine === HQ_MACHINE || row.machine in configured) continue;
    d.store.deleteMachinePower(row.machine);
    d.warn(
      `machine ${row.machine}: left the config, so its power record is cleared; the VM may still run and devd does not stop it`,
    );
  }
}

/** The statuses the factory reads in batch, by alias; empty when it has no batch read. */
async function listStatuses(
  d: SweepDeps,
  aliases: readonly string[],
  deps: ProviderDeps,
): Promise<Map<string, ProviderStatus>> {
  const statuses = d.providers.statuses;
  const found = new Map<string, ProviderStatus>();
  if (d.cloud !== undefined) {
    const shared = await d.cloud();
    for (const alias of aliases) {
      const status = shared.get(alias);
      if (status !== undefined) found.set(alias, status);
    }
    return found;
  }
  if (statuses === undefined) return found;
  const entries = aliases.flatMap((alias) => {
    const config = d.config.machines?.[alias]?.provider;
    return config === undefined ? [] : [{ alias, config }];
  });
  try {
    const got = await statuses(
      entries.map((e) => e.config),
      deps,
    );
    for (const [i, e] of entries.entries()) {
      const status = got[i];
      if (status !== undefined) found.set(e.alias, status);
    }
  } catch {
    // Each machine then asks its own status, as without a batch read.
  }
  return found;
}

/**
 * Marks the running rows of `alias` gone when their unit has ended. The recorded power
 * state goes to the check, so a machine recorded `stopped` frees its rows.
 */
async function markGoneOn(
  d: SweepDeps,
  alias: string,
  stopped: boolean,
  seen: readonly SessionRow[],
): Promise<void> {
  const { runnerFor, store } = d;
  if (!runnerFor || !(store instanceof Store) || d.abandoned?.()) return;
  const lock = await sessionsLock({ lockDir: d.lockDir, clock: d.clock });
  if (!lock.ok) {
    d.warn(`machine ${alias}: could not lock sessions: ${lock.error}`);
    return;
  }
  try {
    if (d.abandoned?.()) return;
    const power = store.getMachinePower(alias);
    const rows = seen.filter((r) => r.status === "running" || r.status === "unreachable");
    if (rows.length === 0) return;
    await markGone(
      rows,
      {
        store,
        runner: runnerFor(alias),
        runnerFor,
        lockDir: d.lockDir,
        skipDoneCleanup: true,
        powerOf: (m) => {
          const current = store.getMachinePower(m);
          return stopped &&
            power?.state === "stopped" &&
            current?.state === "stopped" &&
            current.changed_at === power.changed_at
            ? "stopped"
            : undefined;
        },
        abandoned: d.abandoned,
        skipReadNotes: true,
        clock: d.clock,
        logger: d.logger,
      },
      "sweep.ts:gone-check",
    );
  } finally {
    lock.value.release();
  }
}

async function sweepOne(
  d: SweepDeps,
  alias: string,
  seen: readonly SessionRow[],
  observation: {
    provider: MachineProvider;
    status: Awaited<ReturnType<MachineProvider["status"]>>;
    look: Look | null;
  },
): Promise<boolean | undefined> {
  const { provider, status } = observation;
  const save: Save = (state, idle_since = null) =>
    d.store.setMachinePower({
      machine: alias,
      state,
      changed_at: d.clock.now(),
      idle_polls: 0,
      idle_since,
    });

  if (!status.ok) {
    d.warn(`machine ${alias}: ${describeProviderError(status.error)}`);
    return;
  }
  if (d.abandoned?.()) return;
  // No record means running.
  const record = d.store.getMachinePower(alias);
  switch (status.value.state) {
    case "changing":
      return;
    case "stopped":
      await markUnreachable(d, alias, status.value.raw, seen);
      if (record?.state === "stopping") settleStopping(d, alias, "stopped");
      else if (record?.state !== "stopped") save("stopped");
      return true;
    case "running":
      if (record?.state === "stopping") settleStopping(d, alias, "running");
      // A `stopped` record is a start devd did not see. A first sight starts the grace.
      else if (record?.state !== "running") save("running", d.clock.now());
      else
        await sweepRunning(
          d,
          alias,
          provider,
          observation.look?.record ?? record,
          observation.look?.read ?? null,
        );
      return;
  }
}

/**
 * Clears a `stopping` record this sweep did not write. The stopper owns it: it is cleared
 * when the cloud reports `stopped`, which makes the record `stopped`; or when the cloud
 * reports `running`, the stopper's lease has expired and its stop call is over without
 * effect, which makes it `running` with a new grace. A lease that expires while the stop
 * call may still run releases nothing. A stop call is over only when its stopper recorded
 * that: a stopper whose process is gone may have left a cloud call that still completes.
 */
function settleStopping(d: SweepDeps, alias: string, cloud: "running" | "stopped"): void {
  const claim = d.store.getMachineStop(alias);
  const now = d.clock.now();
  const next = (state: "running" | "stopped"): MachinePowerRow => ({
    machine: alias,
    state,
    changed_at: now,
    idle_polls: 0,
    idle_since: null,
  });
  const owner = claim?.stopper ?? null;
  if (cloud === "stopped") {
    d.store.resolveMachineStop(alias, owner, next("stopped"));
    return;
  }
  // A record with no claim was written by a devd that kept none; its stopper is gone.
  if (claim === null) {
    d.store.resolveMachineStop(alias, null, next("running"));
    return;
  }
  if (now < claim.lease_until) return;
  if (claim.ended_at === null) return;
  d.store.resolveMachineStop(alias, claim.stopper, next("running"));
}

/**
 * Writes the idle count only while the record is the one this poll read. A start that wrote
 * `changed_at` in the meantime keeps its record, and this poll leaves the machine alone.
 */
function countIdle(
  d: SweepDeps,
  alias: string,
  seen: MachinePowerRow,
  idle: number,
  idleSince: number | null,
  busyAt: number | null,
): boolean {
  const now = d.store.getMachinePower(alias);
  if (now?.state !== "running" || now.changed_at !== seen.changed_at) return false;
  if (
    now.idle_polls !== idle ||
    (now.idle_since ?? null) !== idleSince ||
    (now.busy_at ?? null) !== busyAt
  )
    d.store.setMachinePower({ ...now, idle_polls: idle, idle_since: idleSince, busy_at: busyAt });
  return true;
}

/** The fields of a `machine_busy` log record. */
export type BusyPayload = {
  machine: string;
  hq_rows: string[];
  worker_sessions: string[];
  stale_rows: string[];
  spawns_in_flight: string[];
  foreign: number;
  worker_error: string | null;
  load_busy: { load1: number; cores: number } | null;
};

/** The most entries a list in a `machine_busy` record holds. */
const BUSY_LIST_MAX = 20;

/** The most characters a `worker_error` in a `machine_busy` record holds. */
const BUSY_ERROR_MAX = 200;

/**
 * An error message reduced for the log, as well as patterns can: the first line only, then
 * quoted text, text after a marker of command or file output, secret assignments, paths and
 * long token-like words are removed. This is best effort; the class name is kept apart.
 */
export function sanitizeBusyError(text: string): string {
  const first = text.split(/\r?\n/)[0] ?? "";
  return first
    .replace(
      /\b(command|cmd|argv|stdout|stderr|output|content|contents|env)\b\s*[:=].*$/i,
      "$1: <removed>",
    )
    .replace(/(["'`]).*?\1/g, "<removed>")
    .replace(/\b(bearer|basic)\s+\S+/gi, "$1 <removed>")
    .replace(/\b[\w.-]*(key|token|secret|password|passwd|auth)[\w.-]*\s*[:=]\s*\S+/gi, "<removed>")
    .replace(/(?:[A-Za-z]:)?(?:~|\.{0,2})?(?:[\\/][^\s:;,)]+)+/g, "<path>")
    .replace(/\b[A-Za-z0-9_+=-]{20,}\b/g, "<removed>");
}

/** The only error classes and call kinds a `machine_busy` record names; any other is `Error`. */
const BUSY_CLASSES = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "ReferenceError",
  "EvalError",
  "URIError",
  "not-run",
  "no-answer",
  "bad-reply",
  "failed",
]);

/** The class name and the sanitized message, cut to the limit. */
function busyError(e: IdleEvidence): string | null {
  if (e.worker_error === null) return null;
  const named = e.worker_error_class ?? "Error";
  const cls = BUSY_CLASSES.has(named) ? named : "Error";
  return `${cls}: ${sanitizeBusyError(e.worker_error)}`.slice(0, BUSY_ERROR_MAX);
}

/** The evidence of a busy poll as the `machine_busy` record: the listed fields and no others. */
export function busyPayload(alias: string, e: IdleEvidence): BusyPayload {
  const cut = (l: string[]) => l.slice(0, BUSY_LIST_MAX);
  return {
    machine: alias,
    hq_rows: cut(e.hq_rows),
    worker_sessions: cut(e.worker_sessions),
    stale_rows: cut(e.stale_rows),
    spawns_in_flight: cut(e.spawns_in_flight),
    foreign: e.foreign.length,
    worker_error: busyError(e),
    load_busy: e.load_busy === null ? null : { load1: e.load_busy.load1, cores: e.load_busy.cores },
  };
}

/** True when a stop would leave a gone Engineer on `alias` with no free slot to resume in. */
function strandsResume(d: SweepDeps, alias: string): boolean {
  const machines = d.config.machines ?? {};
  const running = new Set(
    Object.keys(machines).filter(
      (a) => a === alias || d.store.getMachinePower(a)?.state === "running",
    ),
  );
  return stopStrands({
    alias,
    machines,
    sessions: d.store.listSessions(),
    running,
    maxEngineers: d.config.maxEngineers,
  });
}

/** Why the sweep leaves `alias` running, or null when it may stop it. */
export function keepReason(
  d: {
    readonly config: Pick<Config, "machines">;
    readonly clock?: Pick<Clock, "now">;
    readonly warn?: (line: string) => void;
    readonly store: Pick<Store, "listSessions"> & {
      readonly stuckSessionIds?: Store["stuckSessionIds"];
    };
  },
  alias: string,
): string | null {
  const hold = holdState(d.config.machines?.[alias]?.keep_until, d.clock?.now());
  if (hold === "active") return "keep_until is set";
  if (hold === "too-far")
    d.warn?.(`machine ${alias}: keep_until is more than 4 hours ahead, so it holds nothing`);
  const all = d.store.listSessions();
  const stuck = d.store.stuckSessionIds?.() ?? new Set<string>();
  if (
    all.some(
      (r) =>
        r.machine === alias &&
        r.status !== "gone" &&
        r.status !== "unreachable" &&
        !stuck.has(r.session_id),
    )
  )
    return "it has a running session";
  return null;
}

/**
 * The cloud reports `alias` stopped: every row on it that is not gone is out of reach, so it
 * becomes `unreachable` with the power state the cloud gave. Pending starts keep their
 * reservation until the worker can confirm their launch outcome.
 */
async function markUnreachable(
  d: SweepDeps,
  alias: string,
  power: string,
  seen: readonly SessionRow[],
): Promise<void> {
  const lock = await sessionsLock({ lockDir: d.lockDir, clock: d.clock }, 5_000);
  if (!lock.ok) {
    d.warn(`machine ${alias}: could not lock sessions: ${lock.error}`);
    return;
  }
  try {
    if (d.abandoned?.()) return;
    markUnreachableLocked(d, alias, power, seen);
  } finally {
    lock.value.release();
  }
}

function markUnreachableLocked(
  d: SweepDeps,
  alias: string,
  power: string,
  seen: readonly SessionRow[],
): void {
  const current = d.store.listSessions();
  for (const r of seen) {
    if (isPendingRemoteStart(r)) continue;
    const now = current.find((row) => row.session_id === r.session_id);
    if (
      now === undefined ||
      now.status === "gone" ||
      now.machine !== r.machine ||
      now.handle !== r.handle ||
      now.started_at !== r.started_at ||
      now.resumed_at !== r.resumed_at
    )
      continue;
    try {
      d.store.markSessionUnreachable(r.session_id, {
        error: `the machine is ${power}`,
        power_state: power,
        last_activity_at: r.idle_since ?? r.resumed_at ?? r.started_at,
        liveness: null,
      });
    } catch (e) {
      d.warn(`machine ${alias}: could not mark ${r.name} unreachable: ${errorText(e)}`);
    }
  }
}

/** Adds the idle time that passed since the last count, if any. Read only: nothing is stopped. */
function countIdleTime(d: SweepDeps, alias: string, idleSince: number, now: number): void {
  try {
    if (d.store.addIdleInterval === undefined || d.store.latestIdleEnd === undefined) return;
    const from = Math.max(idleSince, d.store.latestIdleEnd(alias) ?? idleSince);
    if (from < now) d.store.addIdleInterval(alias, from, now);
  } catch (e) {
    d.warn(`machine ${alias}: idle time not counted: ${errorText(e)}`);
  }
}

/** `d` with the limits of this poll's config, so an edit applies to the next poll. */
function withLimits(d: SweepDeps): SweepDeps {
  const { outside } = d;
  return {
    ...d,
    loadFraction: d.config.sweep?.load_fraction,
    ...(outside === undefined
      ? {}
      : { outside: { read: outside.read, loadLimit: d.config.sweep?.load_limit } }),
  };
}

/** Logs the busy evidence of one look, and warns about what the worker could not say. */
function reportLook(d: SweepDeps, alias: string, look: MachineIdle): void {
  if (!look.idle) d.logger.log({ kind: "machine_busy", ...busyPayload(alias, look.evidence) });
  if (look.evidence.worker_error !== null)
    d.warn(`machine ${alias}: could not list its sessions: ${look.evidence.worker_error}`);
  const outside = describeOutside(look.evidence);
  if (outside !== "") d.warn(`machine ${alias}: ${outside}`);
}

/** The time that a look sets the pause: only a look with the answer busy and no worker error. */
function busyLookAt(look: MachineIdle, now: number): number | null {
  return !look.idle && look.evidence.worker_error === null ? now : null;
}

async function sweepRunning(
  d: SweepDeps,
  alias: string,
  provider: MachineProvider,
  record: MachinePowerRow,
  started: Promise<MachineIdle> | null,
): Promise<void> {
  // A look in the pause is not made. The busy look before it cleared the idle time already.
  if (started === null && inBusyPause(d, record)) return;
  const kept = keepReason(d, alias);
  if (kept !== null) {
    d.logger.log({
      kind: "message",
      level: "info",
      text: `machine ${alias}: not stopped: ${kept}`,
    });
  }
  // The limit is read from the config of this poll, so an edit applies to the next one.
  const sd = withLimits(d);
  const look = await (started ?? machineIdle(sd, alias));
  reportLook(d, alias, look);
  const now = d.clock.now();
  const quiet = look.idle;
  const idle = quiet ? record.idle_polls + 1 : 0;
  const idleSince = quiet ? (record.idle_since ?? now) : null;
  // Only a look that answered busy and had no worker error sets the pause.
  const busyAt = busyLookAt(look, now);
  if (!countIdle(d, alias, record, idle, idleSince, busyAt)) return;
  if (idleSince !== null) countIdleTime(d, alias, idleSince, now);
  if (
    idleSince === null ||
    now - idleSince < idleMs(d.config) ||
    now - record.changed_at < GRACE_MS
  )
    return;
  if (kept !== null || d.abandoned?.() === true) return;
  if (d.config.sweep?.enabled === false) return;
  if (strandsResume(d, alias)) {
    d.warn(`machine ${alias}: not stopped: a session on it could not resume on any machine`);
    return;
  }
  const seen: MachinePowerRow = {
    ...record,
    idle_polls: idle,
    idle_since: idleSince,
    busy_at: null,
  };
  await stopIdleMachine(sd, alias, provider, seen, idle, CALLER);
}
