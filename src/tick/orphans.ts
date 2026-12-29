import { z } from "zod";
import { HQ_MACHINE } from "../core/config.ts";
import { clockDeadline, type Deadline } from "../core/deadline.ts";
import { orphanChecksFold } from "../core/folds/orphan-checks.ts";
import { orphanSpellsFold, type Spell } from "../core/folds/orphan-spells.ts";
import { CardId } from "../core/ids.ts";
import { restoreFromLiveList } from "../sessions/lifecycle.ts";
import { recordLoad } from "./load-use.ts";
import { messageOf, recordError, type TickCtx } from "./pass.ts";

/** The least time (ms) between two `live` calls to one worker. */
const CHECK_EVERY_MS = 600_000;
/** The time (ms) an orphan must stay one before the check stops it. */
const GRACE_MS = 1_800_000;
/** The time (ms) one pass gives the whole stage. */
const STAGE_BUDGET_MS = 60_000;

type Reason = "no-row" | "ended";

/** Why `id` is an orphan on the worker, or null when HQ still tracks it. */
function orphanReason(ctx: TickCtx, id: string): Reason | null {
  const row = ctx.store.getSession(id);
  if (row === null) return "no-row";
  return row.state === "ended" ? "ended" : null;
}

/** The open spells (a seen event with no newer clear) by machine, each with its newest seen event. */
function openSpells(ctx: TickCtx): Map<string, Map<string, Spell>> {
  return ctx.store.fold(orphanSpellsFold);
}

/** The workers to check now, the one checked longest ago first. */
function dueWorkers(ctx: TickCtx): string[] {
  const now = ctx.life.clock.now();
  const last = ctx.store.fold(orphanChecksFold);
  return Object.keys(ctx.config.machines ?? {})
    .filter((alias) => alias !== HQ_MACHINE)
    .filter((alias) => {
      const at = last.get(alias);
      return at === undefined || now - at >= CHECK_EVERY_MS;
    })
    .sort((a, b) => (last.get(a) ?? -1) - (last.get(b) ?? -1) || a.localeCompare(b));
}

/** Whether the worker may be called: running, with no spawn in flight. */
function callable(ctx: TickCtx, alias: string): boolean {
  const state = ctx.store.getMachinePower(alias)?.state;
  return state === "running" && ctx.store.activeSpawnIntents(alias).length === 0;
}

/** Writes the seen and clear events one reply calls for. */
function record(ctx: TickCtx, machine: string, listed: readonly string[]): void {
  const open = openSpells(ctx).get(machine) ?? new Map<string, Spell>();
  const orphans = new Map<string, Reason>();
  for (const id of new Set(listed)) {
    const reason = orphanReason(ctx, id);
    if (reason !== null) orphans.set(id, reason);
  }
  for (const [session, reason] of orphans)
    if (!open.has(session)) ctx.store.appendEvent("tick.orphan-seen", { machine, session, reason });
  for (const session of open.keys())
    if (!orphans.has(session)) ctx.store.appendEvent("tick.orphan-clear", { machine, session });
}

/** What one `stop-unit` call came to. */
type StopOutcome =
  | { readonly kind: "stopped" }
  | { readonly kind: "not-running" }
  | { readonly kind: "error"; readonly detail: string }
  | { readonly kind: "late" };

/** The outcome of one `stop-unit` call, bounded by the time left in the stage. */
async function stopOne(
  ctx: TickCtx,
  machine: string,
  id: string,
  deadline: Deadline,
): Promise<StopOutcome> {
  // The outcome never rejects, so a call that settles after the deadline is caught.
  const outcome = (async (): Promise<StopOutcome> => {
    try {
      const res = await ctx.seams.worker.stopUnit(machine, id, deadline.remainingMs());
      if (!res.ok) return { kind: "error", detail: res.error.detail };
      const reply = res.value;
      if (reply.result === "failed") return { kind: "error", detail: reply.reason };
      if (reply.result === "still-running")
        return { kind: "error", detail: "the unit still runs after the stop" };
      return reply.result === "stopped" ? { kind: "stopped" } : { kind: "not-running" };
    } catch (e) {
      return { kind: "error", detail: messageOf(e) };
    }
  })();
  const settled = await deadline.within(outcome);
  return settled.done ? settled.value : { kind: "late" };
}

/** The listed sessions that stayed orphans for the grace time and still are, with their spell. */
function dueStops(ctx: TickCtx, machine: string, listed: readonly string[]): [string, Spell][] {
  const spells = openSpells(ctx).get(machine) ?? new Map<string, Spell>();
  const now = ctx.life.clock.now();
  const due: [string, Spell][] = [];
  for (const id of new Set(listed)) {
    const spell = spells.get(id);
    if (spell !== undefined && now - spell.at >= GRACE_MS && orphanReason(ctx, id) !== null)
      due.push([id, spell]);
  }
  return due;
}

/** Writes what one stop reply calls for. */
function recordStop(ctx: TickCtx, machine: string, id: string, spell: Spell, result: StopOutcome) {
  if (result.kind === "stopped")
    ctx.store.appendEvent("session.orphan-stopped", { machine, session: id, reason: spell.reason });
  else if (result.kind === "not-running")
    ctx.store.appendEvent("tick.orphan-clear", { machine, session: id });
  else {
    const detail =
      result.kind === "late" ? "the stop did not answer within the stage time" : result.detail;
    recordError(ctx, "", null, "stop", `${machine}: stopping ${id}: ${detail}`);
  }
}

/**
 * Stops each session the reply lists that has been an orphan for the grace time and still is
 * one. A stop that does not succeed is tried again at the next check.
 */
async function stopDue(
  ctx: TickCtx,
  machine: string,
  listed: readonly string[],
  deadline: Deadline,
): Promise<void> {
  for (const [id, spell] of dueStops(ctx, machine, listed)) {
    if (ctx.lockLost !== null || deadline.expired()) return;
    const result = await stopOne(ctx, machine, id, deadline);
    recordStop(ctx, machine, id, spell, result);
    if (result.kind === "late") return;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The ids the worker's `stop-unit` accepts: its request schema is `z.uuid()`. */
const isSessionId = (id: string): boolean => z.uuid().safeParse(id).success;

/**
 * Restores each listed session whose row on this machine HQ marked gone with no exit reason,
 * unless its card is done or ended with an outcome since the row started. A row devd ended on
 * purpose (any exit reason) stays as it is.
 */
function restoreListed(ctx: TickCtx, machine: string, listed: readonly string[]): void {
  for (const id of new Set(listed)) {
    if (!UUID.test(id)) continue;
    const row = ctx.store.getSession(id);
    if (row === null || row.machine !== machine) continue;
    if (row.state !== "stopped" || row.substate !== "unrecorded") continue;
    if (row.card_id !== null) {
      const events = ctx.store.cardEvents(row.card_id);
      const ended = events.some(
        (e) => (e.kind === "card.done" || e.kind === "card.blocked") && e.at >= row.started_at,
      );
      const done = ctx.store.getCard(CardId.parse(row.card_id))?.merge_time != null;
      if (ended || done) continue;
    }
    restoreFromLiveList(
      ctx.store,
      row,
      "devd: HQ had marked this session gone while its unit kept running, and has now restored it. Run devd inbox and continue the work where you stopped.",
    );
  }
}

/** Keeps the box ledger count a worker reported in this pass; none is kept as unknown, so the pass asks once. */
function keepBox(ctx: TickCtx, machine: string, box: { n: number; cap: number } | undefined): void {
  ctx.boxCounts?.set(machine, box ?? null);
}

/** What one `live` call gave: the ids that may be orphans, the ids dropped, and the box count. */
type LiveRead =
  | { listed: string[]; skipped: string[]; box?: { n: number; cap: number } | undefined }
  | { failed: string };

/** Reads the worker's live list. The outcome never rejects, so a call that settles after the deadline is caught. */
async function readLive(ctx: TickCtx, machine: string, deadline: Deadline): Promise<LiveRead> {
  try {
    const live = await ctx.seams.worker.live(machine, deadline.remainingMs());
    if (!live.ok) return { failed: live.error.detail };
    if (live.value.result === "failed") return { failed: live.value.reason };
    recordLoad(ctx, machine, live.value);
    // `stop-unit` accepts only a UUID, so any other id is never an orphan candidate.
    const ids = live.value.sessions.map((s) => s.session_id);
    return {
      listed: ids.filter(isSessionId),
      skipped: ids.filter((id) => !isSessionId(id)),
      box: live.value.box,
    };
  } catch (e) {
    return { failed: messageOf(e) };
  }
}

/** The data of a `tick.orphan-check` event: the ids the check dropped from the reply it read. */
function checkData(machine: string, result: LiveRead) {
  return "skipped" in result ? { machine, skipped: result.skipped } : { machine };
}

/**
 * Checks each running worker for devd sessions that HQ has lost track of, records when
 * each orphan spell began and ended, and stops one that stayed an orphan for 30 minutes.
 * One `live` call per worker at most every 10 minutes, all within one 60 s deadline.
 */
export async function checkOrphans(ctx: TickCtx): Promise<void> {
  const deadline = clockDeadline(ctx.life.clock, STAGE_BUDGET_MS);
  let workers: string[];
  try {
    workers = dueWorkers(ctx);
  } catch (e) {
    recordError(ctx, "", null, "orphan", e);
    return;
  }
  for (const machine of workers) {
    if (ctx.lockLost !== null || deadline.expired()) return;
    try {
      if (!callable(ctx, machine)) continue;
      const outcome = readLive(ctx, machine, deadline);
      const settled = await deadline.within(outcome);
      const result = settled.done
        ? settled.value
        : { failed: "the live call did not answer within the stage time" };
      ctx.store.appendEvent("tick.orphan-check", checkData(machine, result));
      if ("failed" in result) ctx.boxCounts?.set(machine, null);
      if ("failed" in result) recordError(ctx, "", null, "orphan", `${machine}: ${result.failed}`);
      else {
        keepBox(ctx, machine, result.box);
        restoreListed(ctx, machine, result.listed);
        record(ctx, machine, result.listed);
        await stopDue(ctx, machine, result.listed, deadline);
      }
    } catch (e) {
      recordError(ctx, "", null, "orphan", `${machine}: ${messageOf(e)}`);
    }
  }
}
