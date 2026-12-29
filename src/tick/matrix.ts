import type { Clock } from "../core/clock.ts";
import { type Config, HQ_MACHINE, tickMatrix } from "../core/config.ts";
import type { EventRow, Store } from "../core/store.ts";
import { describeSessionError, type SessionRunner } from "../sessions/runner.ts";
import { messageOf, type TickCtx } from "./pass.ts";
import { resultsOf } from "./release.ts";

/** What the matrix rule reads from the tick context. */
export type MatrixCtx = {
  readonly config: Config;
  readonly store: Store;
  /** HQ's installed version. */
  readonly version: string;
  readonly life: { readonly runner: Pick<SessionRunner, "detach">; readonly clock: Clock };
  readonly matrixAfterRead?: () => void;
};

/** An attempt with no `matrix.run` is failed after this long (ms). */
const OPEN_MS = 1_800_000;

/** The version a good sync result says the machine holds: `ok V` or `installed <old> -> V`. */
const heldVersion = (result: string): string | null =>
  /^ok (\S+)$/.exec(result)?.[1] ?? /^installed \S+ -> (\S+)$/.exec(result)?.[1] ?? null;

/** The version the newest good sync result of the machine says it holds, or null. */
function latestHeld(syncs: readonly EventRow[], machine: string): string | null {
  for (const e of syncs.toReversed()) {
    for (const r of resultsOf(e)) {
      const held = r.machine === machine ? heldVersion(r.result) : null;
      if (held !== null) return held;
    }
  }
  return null;
}

/** True when every running machine holds the version, by the latest install evidence. */
function fleetHolds(ctx: MatrixCtx, machines: readonly string[], version: string): boolean {
  const syncs = ctx.store.eventsOfKind("machine.sync");
  return machines.every((machine) => {
    const state = ctx.store.getMachinePower(machine)?.state;
    if (state === "stopped" || state === "stopping") return true;
    return latestHeld(syncs, machine) === version;
  });
}

/**
 * Rule: when `tick.matrix` is true and every running machine holds the version HQ runs,
 * launches `devd matrix run <version>` once, and once more after a failed attempt.
 */
export async function launchMatrix(ctx: MatrixCtx, project: string): Promise<void> {
  const cfg = ctx.config;
  if (!tickMatrix(cfg) || cfg.tick?.release_project !== project) return;
  const version = ctx.version;
  const workers = Object.keys(cfg.machines ?? {}).filter((alias) => alias !== HQ_MACHINE);
  if (!fleetHolds(ctx, workers, version)) return;

  const id = crypto.randomUUID();
  if (!ctx.store.reserveMatrixAttempt(version, id, OPEN_MS, ctx.matrixAfterRead)) return;
  let error: string | null = null;
  try {
    const res = await ctx.life.runner.detach(["matrix", "run", version, "--attempt", id]);
    if (!res.ok) error = describeSessionError(res.error);
  } catch (e) {
    error = messageOf(e);
  }
  ctx.store.appendEvent("tick.matrix-launch", { attempt: id, launched: error === null, error });
}

/** What the matrix notice rule reads from the tick context. */
export type MatrixNoticeCtx = Pick<TickCtx, "tell" | "lockLost"> & {
  readonly config: Config;
  readonly store: Store;
  readonly life: { readonly clock: Clock };
};

const noResult = (version: string, why: string): string =>
  `matrix ${version}: no result (${why}); output none`;

/** The line for the event that closed the attempt first, or null while it is still open. */
function closeLine(ctx: MatrixNoticeCtx, a: EventRow, version: string): string | null {
  const { attempt } = a.data;
  const launch = ctx.store
    .eventsOfKind("tick.matrix-launch")
    .findLast((l) => l.data.attempt === attempt);
  const failedLaunch = launch !== undefined && launch.data.launched !== true ? launch : undefined;
  const run = ctx.store
    .eventsOfKind("matrix.run")
    .find((r) => r.data.attempt === attempt && r.data.version === version);
  if (failedLaunch !== undefined && (run === undefined || failedLaunch.id < run.id))
    return noResult(version, `launch failed: ${String(failedLaunch.data.error)}`);
  if (run !== undefined) {
    const passed = Number(run.data.passed);
    const failed = Number(run.data.failed);
    return `matrix ${version}: ${passed} of ${passed + failed} cases passed; output ${String(run.data.output)}`;
  }
  return ctx.life.clock.now() - a.at >= OPEN_MS ? noResult(version, "timed out") : null;
}

/**
 * Rule: tells `tl:<project>` the result of each matrix attempt, once. The `tick.matrix-notice`
 * event is written before the send, so a send that fails is not repeated on a later tick.
 */
export async function tellMatrixResults(ctx: MatrixNoticeCtx, project: string): Promise<void> {
  if (ctx.lockLost !== null || ctx.config.tick?.release_project !== project) return;
  const noticed = new Set(ctx.store.eventsOfKind("tick.matrix-notice").map((e) => e.data.attempt));
  let failure: unknown;
  for (const a of ctx.store.eventsOfKind("tick.matrix-attempt")) {
    const { version, attempt } = a.data;
    if (typeof version !== "string" || typeof attempt !== "string" || noticed.has(attempt))
      continue;
    const line = closeLine(ctx, a, version);
    if (line === null) continue;
    ctx.store.appendEvent("tick.matrix-notice", { version, attempt });
    try {
      await ctx.tell(["tell", `tl:${project}`, line], undefined, undefined, "matrix-closed");
    } catch (e) {
      failure ??= e;
    }
  }
  if (failure !== undefined) throw failure;
}
