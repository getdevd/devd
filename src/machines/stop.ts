import type { Clock } from "../core/clock.ts";
import { err, ok, type Result } from "../core/result.ts";
import type { MachinePowerRow, Store } from "../core/store.ts";
import { freshRead } from "../remote/pass-reads.ts";
import { sessionsLock } from "../sessions/spawn.ts";
import { describeBusy, type IdleDeps, machineIdle } from "./idle.ts";
import { DEFAULT_LOAD_LIMIT, type OutsideReader, signsOfUse } from "./outside-use.ts";
import { describeProviderError, type MachineProvider, type ProviderError } from "./types.ts";

/**
 * How long a stopper holds a machine before another sweep may ask whether its stop call is
 * over. It is longer than the 120 s the cloud command may take.
 */
const STOP_LEASE_MS = 5 * 60_000;

export type StopDeps = IdleDeps & {
  readonly store: IdleDeps["store"] &
    Pick<
      Store,
      | "getMachinePower"
      | "setMachinePower"
      | "beginMachineStop"
      | "markMachineStopEnded"
      | "resolveMachineStop"
      | "appendEvent"
    >;
  readonly clock: Clock;
  /**
   * The read of the machine over ssh before a stop. A sign of use outside devd, or a failed
   * read, cancels the stop. Without it no read is made.
   */
  readonly outside?: { readonly read: OutsideReader; readonly loadLimit?: number | undefined };
  readonly lockDir: string;
  /** Takes one line for the user. */
  readonly warn: (line: string) => void;
};

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * The only place that stops a machine. Under the sessions lock it looks again for any
 * session, writes `stopping` as this stopper's claim, and looks once more. Only then does it
 * write the stop event and, with the lock released, call the provider. Any look that finds
 * the machine busy, or any record that changed, leaves the machine running and writes no
 * event. `seen` is the `running` record the caller wrote its idle count and `idle_since` on; the stop needs that `idle_since` to be unchanged; `minIdle` is
 * how many idle polls the caller counted, and the event records it as `idle_polls`. `caller`
 * goes in the event.
 */
export async function stopIdleMachine(
  d: StopDeps,
  alias: string,
  provider: MachineProvider,
  seen: MachinePowerRow,
  minIdle: number,
  caller: string,
): Promise<void> {
  const claim = await claimStop(d, alias, seen, minIdle, caller);
  if (!claim.ok) {
    if (claim.error !== null) d.warn(`machine ${alias}: ${claim.error}`);
    return;
  }
  const stopper = claim.value;
  const finish = (state: "running" | "stopped") =>
    d.store.resolveMachineStop(alias, stopper, {
      machine: alias,
      state,
      changed_at: d.clock.now(),
      idle_polls: 0,
    });
  let stopped: Result<void, ProviderError>;
  try {
    stopped = await provider.stop();
  } catch (e) {
    stopped = err({ kind: "spawn-failed", detail: errorText(e) });
  }
  if (stopped.ok) {
    finish("stopped");
    return;
  }
  d.warn(`machine ${alias}: could not stop: ${describeProviderError(stopped.error)}`);
  // The call is over and did nothing we know of. The machine is let go only when the cloud
  // says it still runs; any other answer leaves `stopping` to a later sweep.
  d.store.markMachineStopEnded(alias, stopper);
  let status: Awaited<ReturnType<MachineProvider["status"]>>;
  try {
    status = await provider.status();
  } catch {
    return;
  }
  if (!status.ok) return;
  if (status.value.state === "running") finish("running");
  else if (status.value.state === "stopped") finish("stopped");
}

/**
 * Takes the lock, writes `stopping` and the stop event. Returns this stopper's token, or the
 * line to warn with (null when the reason needs none).
 */
async function claimStop(
  d: StopDeps,
  alias: string,
  seen: MachinePowerRow,
  minIdle: number,
  caller: string,
): Promise<Result<string, string | null>> {
  const lock = await sessionsLock({ lockDir: d.lockDir, clock: d.clock });
  if (!lock.ok) return err(`not stopped: ${lock.error}`);
  try {
    const unchanged = (): MachinePowerRow | null => {
      const now = d.store.getMachinePower(alias);
      return now?.state === "running" &&
        now.changed_at === seen.changed_at &&
        seen.idle_since != null &&
        now.idle_since === seen.idle_since
        ? now
        : null;
    };
    const busy = (why: string): Result<string, string | null> => {
      resetCount(d, alias, seen);
      return err(`not stopped: ${why}`);
    };
    if (unchanged() === null) return err(null);
    const first = await machineIdle(d, alias);
    if (!first.idle) return busy(describeBusy(first.evidence));
    const now = unchanged();
    if (now === null) return err(null);
    const stopper = `${process.pid}:${crypto.randomUUID()}`;
    const begun = d.store.beginMachineStop({
      seen: now,
      stopper,
      lease_until: d.clock.now() + STOP_LEASE_MS,
    });
    if (begun === "changed") return err(null);
    if (begun === "spawn-in-flight") return busy("a spawn has chosen it");
    // The last look, right before the provider call. A session that got in after the first
    // look sends the machine back to `running`, as this stopper owns the record.
    // After the claim the machine is read again as its own calls, never from the pass's snapshot.
    const last = await freshRead(() => machineIdle(d, alias));
    if (!last.idle) {
      backToRunning(d, alias, stopper, seen);
      return err(`not stopped: ${describeBusy(last.evidence)}`);
    }
    const outside = await readOutside(d, alias);
    if (!outside.ok) {
      backToRunning(d, alias, stopper, seen);
      d.store.appendEvent("machine.stop-cancelled", {
        machine: alias,
        caller,
        ...outside.error.event,
      });
      return err(`not stopped: ${outside.error.line}`);
    }
    const outsideRead = outside.value;
    d.store.appendEvent("machine.stop", {
      machine: alias,
      caller,
      evidence: {
        ...last.evidence,
        idle_polls: minIdle,
        ...(outsideRead === undefined ? {} : { outside_read: outsideRead }),
      },
    });
    return ok(stopper);
  } finally {
    lock.value.release();
  }
}

/**
 * The read of the machine before a stop. Ok holds what the stop event records; an error holds
 * the cancel event's fields and the line to warn with. A failed read is an error.
 */
async function readOutside(
  d: StopDeps,
  alias: string,
): Promise<
  Result<
    Record<string, number | string[]> | undefined,
    { event: Record<string, string | string[]>; line: string }
  >
> {
  if (d.outside === undefined) return ok(undefined);
  let reading: Awaited<ReturnType<OutsideReader>>;
  try {
    reading = await d.outside.read(alias);
  } catch (e) {
    reading = err(errorText(e));
  }
  if (!reading.ok)
    return err({ event: { read_error: reading.error }, line: `read failed: ${reading.error}` });
  const signs = signsOfUse(reading.value, d.outside.loadLimit ?? DEFAULT_LOAD_LIMIT);
  if (signs.length > 0) return err({ event: { signs }, line: `outside use: ${signs.join("; ")}` });
  return ok({ load1: reading.value.load1, signs: [] });
}

/** Gives the record back as `running` with no idle count, ending this stopper's claim. */
function backToRunning(d: StopDeps, alias: string, stopper: string, seen: MachinePowerRow): void {
  d.store.resolveMachineStop(alias, stopper, {
    ...seen,
    state: "running",
    idle_polls: 0,
    idle_since: null,
  });
}

/** Clears the idle count and `idle_since`, only while the record is the one the caller read. */
function resetCount(d: StopDeps, alias: string, seen: MachinePowerRow): void {
  const now = d.store.getMachinePower(alias);
  if (
    now?.state !== "running" ||
    now.changed_at !== seen.changed_at ||
    (now.idle_polls === 0 && now.idle_since == null)
  )
    return;
  d.store.setMachinePower({ ...now, idle_polls: 0, idle_since: null });
}
