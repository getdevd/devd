import { HQ_MACHINE } from "../core/config.ts";
import { JOB_DEFERRED_EVENT, type JobKind, resourceGate } from "../machines/resource-gate.ts";
import { cardRecords } from "../pmv/pmv.ts";
import { fitOf, placeEngineer, unhealthyOf } from "../sessions/place.ts";
import type { TickCtx } from "./pass.ts";

/**
 * Passes a job that the tick starts through the resource gate of the machines it may start on.
 * Returns false when every one defers, else true. The spawn picks the machine itself, from the live
 * load of each one. When every one defers, it stores one `job.deferred` event for
 * the job each time the reason changes, starts nothing and asks no one; a later pass tries again.
 * A job that passes again after a wait stores the end of the wait.
 */
export function gateJob(
  ctx: Pick<TickCtx, "store">,
  job: { readonly kind: JobKind; readonly card: string; readonly machines: readonly string[] },
): boolean {
  const gates = job.machines.map((machine) => ({
    machine,
    gate: resourceGate(ctx.store, machine, job.kind),
  }));
  const open = gates.find((g) => g.gate.result === "ok");
  const key = `${job.kind}:${job.card}`;
  const last = ctx.store.eventWhere(JOB_DEFERRED_EVENT, { key }, "newest");
  if (open !== undefined || gates.length === 0) {
    if (last !== null && last.data.reason !== null)
      ctx.store.appendEvent(JOB_DEFERRED_EVENT, {
        key,
        job: job.kind,
        card: job.card,
        machine: open?.machine ?? null,
        reason: null,
      });
    return true;
  }
  const first = gates[0];
  const reason = first?.gate.result === "defer" ? first.gate.reason : "disk";
  if (last === null || last.data.reason !== reason)
    ctx.store.appendEvent(JOB_DEFERRED_EVENT, {
      key,
      job: job.kind,
      card: job.card,
      machine: first?.machine ?? HQ_MACHINE,
      reason,
    });
  return false;
}

/** The spawn arguments, with `--machine` when `machine` is it is a worker; an automatic start keeps `--no-hq`. */
export function pinnedArgs(base: readonly string[], machine: string | undefined): string[] {
  if (machine === undefined || machine === HQ_MACHINE) return [...base];
  return [...base, "--machine", machine];
}

/**
 * The machines that can take a new Engineer or fleet verifier of `project`, before the disk and
 * load rules: each listed worker that placement accepts for the selected repositories `repoKeys`
 * (none: the project's own repository) and for the hosts and machine needs of the card's text.
 * HQ when no machine is listed. Empty when none fits: placement then gives the reason.
 */
export function startMachines(
  ctx: Pick<TickCtx, "config" | "store">,
  project: string,
  card: string,
  repoKeys: readonly string[] = [],
): string[] {
  const all = ctx.config.machines;
  if (all === undefined || Object.keys(all).length === 0) return [HQ_MACHINE];
  const running = ctx.store.runningSessions();
  const fit = fitOf(
    ctx.store.latestCardText(card)?.description ?? "",
    cardRecords(ctx.store, card),
    ctx.store,
  );
  const every = repoKeys.length >= 2 ? repoKeys : [];
  const unhealthy = unhealthyOf(ctx.store, all);
  return Object.entries(all)
    .filter(([alias]) => alias !== HQ_MACHINE)
    .filter(
      ([alias, machine]) =>
        every.every((key) => (machine.repos?.[key]?.length ?? 0) > 0) &&
        placeEngineer({
          machines: { [alias]: machine },
          project: repoKeys[0] ?? project,
          running,
          reachable: new Set([alias]),
          excludeHq: true,
          fit,
          unhealthy,
        }).ok,
    )
    .map(([alias]) => alias);
}

/** The repository keys that the `--repo` flags of spawn arguments name, the primary first. */
export function repoKeysOf(argv: readonly string[]): string[] {
  return argv.flatMap((a, i) => (a === "--repo" ? [argv[i + 1] ?? ""] : []));
}
