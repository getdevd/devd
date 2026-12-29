import { HQ_MACHINE } from "../core/config.ts";
import type { MessageKind } from "../core/message-kinds.ts";
import {
  listProjectInstances,
  type ProjectInstance,
  stopProjectInstance,
} from "../machines/gce.ts";
import { describeProviderError } from "../machines/types.ts";
import type { TickCtx } from "./pass.ts";
import { tellEm } from "./tell-em.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** The default of `sweep.allow_vms`: no VM is listed. */
export const DEFAULT_ALLOW_VMS: readonly string[] = [];
const DEFAULT_IDLE_WAKE_HOURS = 6;
/** The label that marks a VM a live test made on purpose. */
const LIVE_TEST_LABEL = "devd-live-test";

/** The label that lets devd stop a VM it would report. */
const SAFE_STOP_LABEL = "devd-safe-to-stop";

const STOPPED = "tick.orphan-vm-stopped";
const STOP_FAILED = "tick.orphan-vm-stop-failed";
const LISTED = "tick.orphan-vm-listed";
const TOLD = "tick.orphan-vm-told";
const IDLE_TOLD = "tick.idle-machine-told";

/** True when `kind` has an event named `name` at most one `window` ago. */
function recent(
  ctx: TickCtx,
  kind: string,
  match: Record<string, string>,
  window: number,
): boolean {
  const last = ctx.store.eventWhere(kind, match, "newest");
  return last !== null && ctx.life.clock.now() - last.at < window;
}

/** Tells the EM once per `key` per day; the event follows a delivered tell, so a failed tell retries. */
async function tellOnce(
  ctx: TickCtx,
  project: string,
  kind: string,
  key: string,
  line: string,
  messageKind: MessageKind,
) {
  if (recent(ctx, kind, { name: key }, DAY_MS)) return;
  if (await tellEm(ctx, project, "cloud", line, messageKind))
    ctx.store.appendEvent(kind, { project, name: key });
}

/** A running machine that has had no session for over `sweep.idle_wake_hours` wakes the EM. */
async function idleMachines(ctx: TickCtx, project: string): Promise<void> {
  const hours = ctx.config.sweep?.idle_wake_hours ?? DEFAULT_IDLE_WAKE_HOURS;
  const now = ctx.life.clock.now();
  for (const alias of Object.keys(ctx.config.machines ?? {}).sort()) {
    if (alias === HQ_MACHINE) continue;
    const row = ctx.store.getMachinePower(alias);
    if (row?.state !== "running" || row.idle_since == null) continue;
    if (now - row.idle_since <= hours * HOUR_MS) continue;
    const idle = Math.floor((now - row.idle_since) / HOUR_MS);
    await tellOnce(
      ctx,
      project,
      IDLE_TOLD,
      alias,
      `machine ${alias} is running and has had no session for ${idle} h; devd does not stop it`,
      "machine-idle",
    );
  }
}

type Target = NonNullable<NonNullable<TickCtx["config"]["machines"]>[string]["provider"]>;

/** Stops one labeled VM, never deletes it; a stop tells the EM after, a failed stop once per day. */
async function stopVm(
  ctx: TickCtx,
  project: string,
  p: Target,
  i: ProjectInstance,
  logger: NonNullable<TickCtx["logger"]>,
): Promise<void> {
  let failure: string | null = null;
  try {
    const res = await stopProjectInstance(p.project, p.account, i.zone, i.name, {
      clock: ctx.life.clock,
      logger,
      exec: ctx.exec,
    });
    if (!res.ok) failure = describeProviderError(res.error);
  } catch (e) {
    failure = e instanceof Error ? e.message : String(e);
  }
  if (failure !== null) {
    logger.log({
      kind: "message",
      level: "warn",
      text: `unlisted-VM check: stopping ${i.name} in zone ${i.zone} failed: ${failure}`,
    });
    await tellOnce(
      ctx,
      project,
      STOP_FAILED,
      i.name,
      `cloud VM ${i.name} in project ${p.project}, zone ${i.zone} carries ${SAFE_STOP_LABEL}=true, but devd could not stop it: ${failure}`,
      "cloud-vm-stop-failed",
    );
    return;
  }
  ctx.store.appendEvent(STOPPED, { project, name: i.name, zone: i.zone });
  await tellEm(
    ctx,
    project,
    "cloud",
    `devd stopped cloud VM ${i.name} in project ${p.project}, zone ${i.zone}: it had no use and carries ${SAFE_STOP_LABEL}=true; devd never deletes a VM`,
    "cloud-vm-stopped",
  );
}

/** Tells the EM of each running, unnamed, unallowed, unlabeled instance of one cloud project. */
async function listTarget(ctx: TickCtx, project: string, p: Target, skip: Set<string>) {
  const logger = ctx.logger ?? { log: () => {} };
  const warn = (why: string) =>
    logger.log({
      kind: "message",
      level: "warn",
      text: `unlisted-VM check: listing project ${p.project} failed: ${why}`,
    });
  let listed: Awaited<ReturnType<typeof listProjectInstances>>;
  try {
    listed = await listProjectInstances(p.project, p.account, {
      clock: ctx.life.clock,
      logger,
      exec: ctx.exec,
    });
  } catch (e) {
    return warn(e instanceof Error ? e.message : String(e));
  }
  if (!listed.ok) return warn(describeProviderError(listed.error));
  for (const i of listed.value) {
    if (i.status !== "RUNNING" || skip.has(i.name) || i.labels[LIVE_TEST_LABEL] === "true")
      continue;
    if (i.labels[SAFE_STOP_LABEL] === "true") {
      await stopVm(ctx, project, p, i, logger);
      continue;
    }
    const line = `cloud VM ${i.name} runs in project ${p.project}, zone ${i.zone}, machine type ${i.machineType}, and no devd machine config names it; devd does not stop it`;
    await tellOnce(ctx, project, TOLD, i.name, line, "cloud-vm-unlisted");
  }
}

/**
 * Rule: wakes the EM about cloud VMs that cost money and that devd does not watch. It reads and
 * never deletes; it stops only a VM labeled `devd-safe-to-stop=true` (see below). Once per hour (a `tick.orphan-vm-listed` event holds the time, so a new
 * process obeys it) it lists every instance of each cloud project and account of the config.
 * A RUNNING instance that no machine names, that is not in `sweep.allow_vms` (default
 * empty) and has no label `devd-live-test=true` is told once per name per day. A
 * configured machine running with `idle_since` older than `sweep.idle_wake_hours` (default 6)
 * is told by the same day limit. A reported VM with the label `devd-safe-to-stop=true` is stopped
 * (never deleted), logged as a `tick.orphan-vm-stopped` event, and the EM is told after; a failed
 * stop is logged and told once per day. A failed list sends nothing and logs one line.
 */
export async function orphanVms(ctx: TickCtx, project: string): Promise<void> {
  await idleMachines(ctx, project);
  const machines = Object.values(ctx.config.machines ?? {});
  const providers = machines.flatMap((m) => (m.provider === undefined ? [] : [m.provider]));
  if (providers.length === 0) return;
  if (recent(ctx, LISTED, { scope: "all" }, HOUR_MS)) return;
  ctx.store.appendEvent(LISTED, { scope: "all" });
  // A VM that a machine names or the allow-list holds is never reported.
  const skip = new Set([
    ...providers.map((p) => p.instance),
    ...(ctx.config.sweep?.allow_vms ?? DEFAULT_ALLOW_VMS),
  ]);
  const targets = new Map(providers.map((p) => [JSON.stringify([p.project, p.account]), p]));
  for (const p of targets.values()) await listTarget(ctx, project, p, skip);
}
