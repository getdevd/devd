import { HQ_MACHINE } from "../core/config.ts";
import { Deferred } from "../core/deferred.ts";
import { addOwnerNeed } from "../core/owner-need.ts";
import { DISK_READ_EVENT } from "../machines/disk.ts";
import {
  endIncident,
  HEALTH_EVENT,
  type Health,
  type HealthReason,
  type HealthState,
  healthOf,
  REPAIR_EVENT,
  type RepairRecord,
  repairOf,
} from "../machines/health.ts";
import { OUTAGE_REPORT_AFTER_MS } from "../machines/outage.ts";
import { resourceGate } from "../machines/resource-gate.ts";
import { takesEngineers } from "../sessions/place.ts";
import { describeSessionError } from "../sessions/runner.ts";
import { TickCallError } from "./calls.ts";
import { messageOf, type TickCtx } from "./pass.ts";

/** How long a repair may run with no result before the worker is `broken`. */
const REPAIR_LIMIT_MS = 15 * 60_000;

/** The id that the owner needs of worker health carry in place of a card. */
const NEED_CARD = "machine-health";

/** The text of each reason in the owner need. */
const REASON_TEXT: Readonly<Record<HealthReason, string>> = {
  "no-answer": "it does not answer",
  "old-version": "it runs another devd version than HQ",
  "disk-critical": "its disk is critical",
};

/** What a worker shows now: the first of these that holds, or null when it is fine. */
async function conditionOf(ctx: TickCtx, alias: string): Promise<HealthReason | null> {
  const probe = ctx.seams.worker.probe;
  let answer: "ok" | "old-version" | "no-answer" = "ok";
  if (probe !== undefined) {
    try {
      answer = await probe(alias, ctx.version);
    } catch (e) {
      // A deferral (the pass budget or a quota ended) is no answer of the worker: it waits.
      if (e instanceof Deferred || (e instanceof TickCallError && e.deferral)) throw e;
      answer = "no-answer";
    }
  }
  if (answer === "no-answer") return "no-answer";
  if (answer === "old-version") return "old-version";
  const gate = resourceGate(ctx.store, alias, "engineer");
  return gate.result === "defer" && gate.reason === "disk" ? "disk-critical" : null;
}

/** Stores a health event when the state or the reason differs from the newest one. */
function write(
  ctx: TickCtx,
  alias: string,
  now: Health,
  next: { state: HealthState; reason: HealthReason; incident: number; since?: number | null },
  need: number | null = now.state === "ok" ? null : now.need,
): void {
  if (now.state === next.state && now.reason === next.reason && now.need === need) return;
  ctx.store.appendEvent(HEALTH_EVENT, {
    machine: alias,
    state: next.state,
    reason: next.reason,
    incident: next.incident,
    since: next.since ?? null,
    need,
  });
}

/** The words of the repair that ran, for the owner need. */
function repairText(ctx: TickCtx, alias: string, h: Health, reason: HealthReason): string {
  if (reason === "no-answer") return "no repair ran: devd restarts no machine";
  const r = repairOf(ctx.store, alias, h.incident, reason);
  if (r.start === null) return "no repair ran";
  if (r.end === null) return "the repair started and gave no result in 15 minutes";
  const result = r.end.ok ? "ended" : "failed";
  const disk =
    reason === "disk-critical"
      ? r.end.stillCritical === false
        ? "; the disk is not critical after it"
        : "; the disk is still critical after it"
      : "";
  return `the repair ${result}${disk}`;
}

/** Marks the worker `broken` and adds the one owner need of the incident. */
function breakWorker(
  ctx: TickCtx,
  alias: string,
  h: Health,
  reason: HealthReason,
  incident: number,
  since: number | null,
): void {
  let need = h.state === "ok" ? null : h.need;
  if (need === null)
    need = addOwnerNeed(ctx.store, {
      card: NEED_CARD,
      what: `Worker ${alias} is broken: ${REASON_TEXT[reason]}; devd starts no session there until it is fixed. ${repairText(ctx, alias, { ...h, incident }, reason)}. Fix ${alias}.`,
      env: null,
      machine: alias,
      project: null,
      by: "devd",
      kind: "human-action",
      resource: `health@${alias}`,
    });
  write(ctx, alias, h, { state: "broken", reason, incident, since }, need);
}

/** Stores the start of the one repair of `reason`, then runs `devd machine repair` detached. */
async function startRepair(
  ctx: TickCtx,
  alias: string,
  incident: number,
  reason: HealthReason,
): Promise<void> {
  ctx.store.appendEvent(REPAIR_EVENT, { machine: alias, incident, reason, phase: "start" });
  let error: string | null = null;
  try {
    const res = await ctx.life.runner.detach(["machine", "repair", alias]);
    if (!res.ok) error = describeSessionError(res.error);
  } catch (e) {
    error = messageOf(e);
  }
  if (error !== null)
    ctx.store.appendEvent(REPAIR_EVENT, {
      machine: alias,
      incident,
      reason,
      phase: "end",
      ok: false,
      detail: `could not start: ${error}`,
    });
}

/**
 * Rule: keeps one health state for each worker that takes Engineers: `ok`, `repairing` or
 * `broken`, with the reason `no-answer`, `old-version` or `disk-critical`. A state is stored
 * only when it or its reason changes. For `old-version` and `disk-critical` it starts the one
 * repair of that reason in the incident (`devd machine repair`, detached, its start stored
 * first). The worker is `broken` when it is still bad after the repair, or 15 minutes after
 * the start with no result; a silent worker is `broken` after `OUTAGE_REPORT_AFTER_MS`. A
 * `broken` worker gets one owner need for the incident, closed when the worker is `ok` again.
 * A stopped worker is not read: its `no-answer` and `old-version` incident ends, the wake path
 * checks it. HQ is never judged.
 */
export async function machineHealth(ctx: TickCtx, _project: string): Promise<void> {
  const machines = ctx.config.machines;
  if (machines === undefined) return;
  for (const alias of Object.keys(machines).sort()) {
    const machine = machines[alias];
    if (alias === HQ_MACHINE || machine === undefined) continue;
    if (!takesEngineers(alias, machine, machines)) continue;
    const h = healthOf(ctx.store, alias);
    if ((ctx.store.getMachinePower(alias)?.state ?? "running") !== "running") {
      if (h.state !== "ok" && h.reason !== "disk-critical")
        endIncident(ctx.store, alias, "it is stopped; the wake path checks it");
      continue;
    }
    await judge(ctx, alias, h);
  }
}

async function judge(ctx: TickCtx, alias: string, h: Health): Promise<void> {
  const incident = h.state === "ok" ? h.incident + 1 : h.incident;
  // The repair records are read before the worker is looked at: an ended repair is then older than
  // what is seen, so a repair that ends during this look is judged by the next pass, not by this.
  const records = {
    "old-version": repairOf(ctx.store, alias, incident, "old-version"),
    "disk-critical": repairOf(ctx.store, alias, incident, "disk-critical"),
  };
  const reason = await conditionOf(ctx, alias);
  if (reason === null) return endIncident(ctx.store, alias, "it is ok again");
  if (reason === "no-answer") return judgeSilent(ctx, alias, h, incident);
  if (h.state === "ok" || h.reason !== reason)
    write(ctx, alias, h, { state: "repairing", reason, incident });
  const repair = records[reason];
  if (repair.start === null) return startRepair(ctx, alias, incident, reason);
  if (repair.end === null) {
    // No result 15 minutes after the start: the worker is broken.
    if (ctx.life.clock.now() - repair.start.at >= REPAIR_LIMIT_MS)
      breakWorker(ctx, alias, h, reason, incident, null);
    return;
  }
  if (stillBadAfter(ctx, alias, reason, repair.end))
    breakWorker(ctx, alias, h, reason, incident, null);
}

/**
 * Whether the worker is bad after its repair ended. A version repair that ended leaves the worker
 * bad while the probe still says so. A disk repair is judged by the reading it took itself: a
 * read that was fine clears it unless a critical reading newer than the repair result exists;
 * otherwise the worker stays `repairing` until the next pass reads the disk again, and is broken
 * 15 minutes after the result.
 */
function stillBadAfter(
  ctx: TickCtx,
  alias: string,
  reason: HealthReason,
  end: NonNullable<RepairRecord["end"]>,
): boolean {
  if (reason !== "disk-critical" || end.stillCritical !== false) return true;
  const newest = ctx.store.eventWhere(DISK_READ_EVENT, { machine: alias }, "newest");
  if (newest !== null && newest.id > end.id && newest.data.critical === true) return true;
  return ctx.life.clock.now() - end.at >= REPAIR_LIMIT_MS;
}

/** A worker that does not answer: `repairing` at the first miss, `broken` after the outage limit. */
function judgeSilent(ctx: TickCtx, alias: string, h: Health, incident: number): void {
  const now = ctx.life.clock.now();
  const since = h.state !== "ok" && h.reason === "no-answer" && h.since !== null ? h.since : now;
  if (now - since >= OUTAGE_REPORT_AFTER_MS)
    breakWorker(ctx, alias, h, "no-answer", incident, since);
  else write(ctx, alias, h, { state: "repairing", reason: "no-answer", incident, since });
}
