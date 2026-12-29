import { HQ_MACHINE } from "../core/config.ts";
import { orphanChecksFold } from "../core/folds/orphan-checks.ts";
import { orphanSpellsFold, type Spell } from "../core/folds/orphan-spells.ts";
import type { SessionRow } from "../core/store.ts";
import { refOf } from "../sessions/ref.ts";
import { describeSessionError, type SessionRef } from "../sessions/runner.ts";
import { messageOf, recordError, type TickCtx } from "./pass.ts";
import { endFinishedVerifiers } from "./verify-landed.ts";

/** The least time (ms) between two reads of the units and panes of HQ. */
const CHECK_EVERY_MS = 600_000;
/** The time (ms) a unit must stay eligible before the check stops it. */
const GRACE_MS = 1_800_000;

/** Why a unit of HQ is eligible to be stopped. */
type Reason = "no-row" | "other-machine" | "stopped" | "ended";

/** The unit and pane of a row-less id: the names the runner gives a session. */
function refOfId(id: string): SessionRef {
  return {
    sessionId: id,
    name: `devd-${id}`,
    runtime: "claude",
    handle: `devd-session-${id}`,
  };
}

/**
 * Why the unit or pane of `id` may be stopped, or null when it may not. A running row keeps its
 * unit. A stopped row of an open card with no recorded reason is left to the restore.
 */
function eligibility(ctx: TickCtx, row: SessionRow | null): Reason | null {
  if (row === null) return "no-row";
  if (row.machine !== HQ_MACHINE) return "other-machine";
  if (row.state === "running") return null;
  if (row.state === "ended") return "ended";
  if (
    row.substate === "unrecorded" &&
    !(row.card_id !== null && ctx.store.hasCardDone(row.card_id))
  )
    return null;
  return "stopped";
}

/** True for a unit that is stopped in the pass of its first observation. */
const immediate = (row: SessionRow | null): boolean =>
  row !== null &&
  row.state === "ended" &&
  (row.substate === "card-closed" || row.verifier === true);

/** The ids that HQ lists as units or panes, or the reason the list failed. */
async function listed(ctx: TickCtx): Promise<Set<string> | string> {
  const runner = ctx.life.runner;
  const ids = new Set<string>();
  const units = await runner.loadedUnits?.();
  if (units !== undefined) {
    if (!units.ok) return `listing the units failed: ${describeSessionError(units.error)}`;
    for (const id of units.value) ids.add(id);
  }
  const panes = await runner.machineSessions();
  if (!panes.ok) return `listing the panes failed: ${describeSessionError(panes.error)}`;
  for (const s of panes.value) ids.add(s.sessionId);
  return ids;
}

/** Writes the seen and clear events one list calls for; returns the open spells. */
function recordSpells(ctx: TickCtx, ids: ReadonlySet<string>): Map<string, Spell> {
  const open = new Map(ctx.store.fold(orphanSpellsFold).get(HQ_MACHINE) ?? []);
  for (const id of ids) {
    const reason = eligibility(ctx, ctx.store.getSession(id));
    if (reason !== null && !open.has(id)) {
      ctx.store.appendEvent("tick.orphan-seen", { machine: HQ_MACHINE, session: id, reason });
      open.set(id, { at: ctx.life.clock.now(), reason });
    }
    if (reason === null && open.has(id)) {
      ctx.store.appendEvent("tick.orphan-clear", { machine: HQ_MACHINE, session: id });
      open.delete(id);
    }
  }
  for (const id of [...open.keys()])
    if (!ids.has(id)) {
      ctx.store.appendEvent("tick.orphan-clear", { machine: HQ_MACHINE, session: id });
      open.delete(id);
    }
  return open;
}

/** Stops the unit of one id when it is still eligible; a failure is a tick error and the spell stays. */
async function stopOne(ctx: TickCtx, id: string, spell: Spell): Promise<void> {
  // The row is read again here: the tick holds the sessions lock that a resume takes, so a
  // resume that won it first has made the row `running`, and its unit stays.
  const row = ctx.store.getSession(id);
  const reason = eligibility(ctx, row);
  if (reason === null) return;
  const ref = row !== null && row.machine === HQ_MACHINE ? refOf(row) : refOfId(id);
  const stopped = await ctx.life.runner.stop(ref);
  if (!stopped.ok) {
    recordError(
      ctx,
      "",
      row?.card_id ?? null,
      "stop",
      `hq: stopping ${id}: ${describeSessionError(stopped.error)}`,
    );
    return;
  }
  ctx.store.appendEvent("session.orphan-stopped", {
    machine: HQ_MACHINE,
    session: id,
    reason: spell.reason,
  });
  ctx.store.appendEvent("tick.orphan-clear", { machine: HQ_MACHINE, session: id });
}

/**
 * Stops the session units and panes on HQ that no running row claims. It lists the loaded units
 * and the panes at most every 10 minutes and joins them with the rows by session id. A unit is
 * eligible when its row is absent, lives on another machine, or is `stopped` or `ended`. It is
 * stopped 30 minutes after its first recorded observation, except the unit of an ended/card-closed
 * row and of a finished verifier, which is stopped in the pass that sees it. A unit of a `running`
 * row is never stopped. A failed list or stop is a tick error and the spell stays open.
 */
export async function checkHqUnits(ctx: TickCtx): Promise<void> {
  await endFinishedVerifiers(ctx);
  const now = ctx.life.clock.now();
  const last = ctx.store.fold(orphanChecksFold).get(HQ_MACHINE);
  if (last !== undefined && now - last < CHECK_EVERY_MS) return;
  ctx.store.appendEvent("tick.orphan-check", { machine: HQ_MACHINE });
  try {
    const ids = await listed(ctx);
    if (typeof ids === "string") {
      recordError(ctx, "", null, "orphan", `hq: ${ids}`);
      return;
    }
    const open = recordSpells(ctx, ids);
    for (const [id, spell] of open) {
      if (ctx.lockLost !== null) return;
      const due = immediate(ctx.store.getSession(id)) || now - spell.at >= GRACE_MS;
      if (due) await stopOne(ctx, id, spell);
    }
  } catch (e) {
    recordError(ctx, "", null, "orphan", `hq: ${messageOf(e)}`);
  }
}
