import type { Clock } from "../core/clock.ts";
import { err, ok, type Result } from "../core/result.ts";
import type { Store } from "../core/store.ts";
import type { Transport } from "../remote/transport.ts";
import { describeProviderError, type MachineProvider } from "./types.ts";

const POLL_MS = 5_000;
const CHANGING_LIMIT_MS = 120_000;
const READY_LIMIT_MS = 180_000;
const PROBE_MS = 10_000;

export type EnsureDeps = {
  readonly alias: string;
  readonly provider: MachineProvider;
  readonly transport: Transport;
  readonly store: Pick<
    Store,
    "getMachinePower" | "setMachinePower" | "eventsOfKind" | "appendEvent" | "addDevdMessage"
  >;
  readonly clock: Clock;
  /** Sends a text to the EM. Default: a stored message from `machines`. */
  readonly tell?: ((text: string) => void) | undefined;
};

const NOTICE_EVENT = "machine.iam-notice";
const NOTICE_EVERY_MS = 3_600_000;

/**
 * Tells the EM about a missing grant, at most once an hour per machine. The time of a
 * tell is stored only after the tell worked, so a failed send is tried again next time.
 */
function tellMissingPermission(d: EnsureDeps, line: string): void {
  try {
    const now = d.clock.now();
    const recent = d.store
      .eventsOfKind(NOTICE_EVENT)
      .some(
        (e) =>
          e.data.machine === d.alias &&
          typeof e.data.at === "number" &&
          now - e.data.at < NOTICE_EVERY_MS,
      );
    if (recent) return;
    if (d.tell) d.tell(line);
    else
      d.store.addDevdMessage({
        kind: "machine-power",
        type: "message",
        from: "machines",
        to: "em",
        text: line,
      });
    d.store.appendEvent(NOTICE_EVENT, { machine: d.alias, at: now });
  } catch {
    // A failed tell changes neither the printed line nor the exit code.
  }
}

/** Whether `true` exits 0 on the machine; any failure or exception means not yet. */
async function answers(d: EnsureDeps, timeoutMs: number): Promise<boolean> {
  try {
    const res = await d.transport.exec(d.alias, ["true"], { timeoutMs });
    return res.ok && res.value.exitCode === 0;
  } catch {
    return false;
  }
}

/** Waits while the cloud reports `changing`, starts a stopped machine, records it running. */
async function bringUp(d: EnsureDeps): Promise<Result<void, string>> {
  const { alias, clock } = d;
  const markRunning = () =>
    d.store.setMachinePower({
      machine: alias,
      state: "running",
      changed_at: clock.now(),
      idle_polls: 0,
      idle_since: null,
    });
  const changingEnd = clock.now() + CHANGING_LIMIT_MS;
  for (;;) {
    const status = await d.provider.status();
    if (!status.ok) return err(`machine ${alias}: ${describeProviderError(status.error)}`);
    const { state } = status.value;
    if (state === "changing") {
      if (clock.now() >= changingEnd) {
        return err(`machine ${alias} is still changing state after 120 s`);
      }
      await clock.sleep(POLL_MS);
      continue;
    }
    if (state === "stopped") return startStopped(d, markRunning);
    return recordRunning(d, markRunning);
  }
}

/** Starts a machine the cloud says is stopped. A stopper owns a `stopping` record before and after. */
async function startStopped(d: EnsureDeps, markRunning: () => void): Promise<Result<void, string>> {
  if (d.store.getMachinePower(d.alias)?.state === "stopping") {
    return err(`machine ${d.alias} is being stopped`);
  }
  const started = await d.provider.start();
  if (!started.ok) {
    if (started.error.kind === "missing-permission") {
      tellMissingPermission(d, started.error.line);
      return err(started.error.line);
    }
    return err(`machine ${d.alias}: could not start: ${describeProviderError(started.error)}`);
  }
  if (d.store.getMachinePower(d.alias)?.state === "stopping") {
    return err(`machine ${d.alias} is being stopped`);
  }
  // A start renews the sweep grace even when the record already said `running`.
  markRunning();
  return ok(undefined);
}

/** Records a machine the cloud says runs. A stopper owns a `stopping` record: it is not rewritten. */
function recordRunning(d: EnsureDeps, markRunning: () => void): Result<void, string> {
  const power = d.store.getMachinePower(d.alias)?.state;
  if (power === "stopping") return err(`machine ${d.alias} is being stopped`);
  if (power !== "running") markRunning();
  return ok(undefined);
}

/**
 * Starts the machine when the cloud says it is stopped, then waits until it answers.
 * After a successful start the record stays `running` even when the machine never answers.
 */
export async function ensureRunning(d: EnsureDeps): Promise<Result<void, string>> {
  const up = await bringUp(d);
  if (!up.ok) return up;
  const end = d.clock.now() + READY_LIMIT_MS;
  for (;;) {
    const left = end - d.clock.now();
    if (left <= 0) {
      return err(
        `machine ${d.alias} did not answer within 180 s; check key expiry for it in devd doctor`,
      );
    }
    if (await answers(d, Math.min(PROBE_MS, left))) return ok(undefined);
    await d.clock.sleep(Math.min(POLL_MS, end - d.clock.now()));
  }
}
