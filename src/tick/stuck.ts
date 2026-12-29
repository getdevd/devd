import { tickStuckAfterMinutes } from "../core/config.ts";
import type { EventRow } from "../core/store.ts";
import {
  describeCardError,
  inOpenProject,
  keyIn,
  listBacklog,
  listCards,
  milestoneMatches,
  type OpenConnection,
  resolveCurrentMilestone,
} from "../trackers/cards.ts";
import { observeIdleCards, observeStalls } from "./blocker.ts";
import { type Blocker, blockerLines } from "./blockers.ts";
import { connectionOf } from "./finish.ts";
import { idleWorkLine, type StuckLeftover, stuckLine } from "./lines.ts";
import { type FlagWritten, recordError, recordFlag, type TickCtx } from "./pass.ts";
import { noEngineer } from "./stale.ts";
import { computeStall, recordNotStarted } from "./stall.ts";
import { askUnknown } from "./unknown.ts";

const MINUTE_MS = 60_000;
const DEFAULT_BACKLOG = "Backlog";

/** The open cards of the current milestone, and the ones among them that nothing picks. */
type Milestone = {
  readonly name: string;
  readonly open: number;
  readonly leftovers: readonly StuckLeftover[];
};

/** The newest spell event of the project; a seen event is an open spell. */
function openSpell(ctx: TickCtx, project: string): EventRow | null {
  let newest: EventRow | null = null;
  for (const e of ctx.store.eventsOfKind("tick.stuck-seen", "tick.stuck-clear"))
    if (e.data.project === project) newest = e;
  return newest !== null && newest.kind === "tick.stuck-seen" ? newest : null;
}

/** The project's current milestone name: the config's, else the first open one; null if none. */
async function currentMilestone(
  ctx: TickCtx,
  project: string,
  open: OpenConnection,
): Promise<{ name: string | null } | null> {
  const name = await resolveCurrentMilestone(open, ctx.store);
  if (!name.ok) {
    recordError(ctx, project, null, "card", describeCardError(name.error));
    return null;
  }
  return { name: name.value };
}

/** The open cards of the milestone and its leftovers, or null after a tracker error. */
async function milestoneCards(
  ctx: TickCtx,
  project: string,
  open: OpenConnection,
  milestone: string,
  list: typeof listCards,
): Promise<Milestone | null> {
  const cache = { store: ctx.store, clock: ctx.life.clock };
  const listed = await list(cache, open, false);
  const backlog = await listBacklog(cache, open, { project: open.project ?? project, milestone });
  for (const r of [listed, backlog]) {
    if (!r.ok) {
      recordError(ctx, project, null, "card", describeCardError(r.error));
      return null;
    }
  }
  if (!listed.ok || !backlog.ok) return null;
  const { done, in_progress } = open.connection.states;
  const backlogName = open.connection.states.backlog ?? DEFAULT_BACKLOG;
  const cards = [...listed.value.filter((c) => c.state !== done), ...backlog.value].filter(
    (c) => inOpenProject(open, c.project) && milestoneMatches(c.milestone, milestone),
  );
  const leftovers: StuckLeftover[] = [];
  const sessions = ctx.store.listSessions();
  for (const c of cards) {
    if (c.state === backlogName) leftovers.push({ id: c.id, state: c.state, noEngineer: false });
    else if (c.state === in_progress && noEngineer(ctx, c.id, sessions))
      leftovers.push({ id: c.id, state: c.state, noEngineer: true });
  }
  return { name: milestone, open: cards.length, leftovers };
}

/** The `em` level is up when the newest `em` session row is not gone. */
function emUp(ctx: TickCtx): boolean {
  const rows = ctx.store.listSessions().filter((r) => r.name === "em");
  const newest = rows[rows.length - 1];
  return newest !== undefined && newest.status !== "gone";
}

/**
 * Flags a current milestone whose open cards are all leftovers for `tick.stuck_after_minutes`.
 * A `tick.stuck-seen` event starts the clock of a spell; a `tick.stuck-clear` ends it. The key
 * of the flag holds the seen id, so a spell is told once per level.
 */
export async function stuckMilestone(
  ctx: TickCtx,
  project: string,
  flags: FlagWritten[],
  list: typeof listCards = listCards,
): Promise<void> {
  const open = connectionOf(ctx, project);
  if (open === null || open.project === undefined) return;
  const current = await currentMilestone(ctx, project, open);
  if (current === null) return;
  const found =
    current.name === null ? null : await milestoneCards(ctx, project, open, current.name, list);
  if (current.name !== null && found === null) return;
  const spell = settle(ctx, project, found);
  if (found === null) return;
  if (spell === null) {
    if (found.open > 0 && found.open === found.leftovers.length)
      ctx.store.appendEvent("tick.stuck-seen", { project, milestone: found.name });
    return;
  }
  const minutes = tickStuckAfterMinutes(ctx.config);
  const first = found.leftovers[0];
  if (first === undefined || ctx.life.clock.now() - spell.at < minutes * MINUTE_MS) return;
  const flag = recordFlag(ctx, project, {
    card: first.id,
    key: `stuck:${project}:${spell.id}`,
    text: stuckLine(project, found.name, found.leftovers),
    waitMs: minutes * MINUTE_MS,
    levels: emUp(ctx) ? ["em", "owner"] : ["tl", "em", "owner"],
  });
  if (flag !== null) flags.push(flag);
}

/** The open spell after this pass: a spell on another milestone, or with no leftover, ends. */
function settle(ctx: TickCtx, project: string, found: Milestone | null): EventRow | null {
  const spell = openSpell(ctx, project);
  if (spell === null) return null;
  if (found !== null && spell.data.milestone === found.name && found.leftovers.length > 0)
    return spell;
  ctx.store.appendEvent("tick.stuck-clear", { project, milestone: String(spell.data.milestone) });
  return null;
}

/** The newest idle-work spell event of the project; a seen event is an open spell. */
function openIdleSpell(ctx: TickCtx, project: string): EventRow | null {
  let newest: EventRow | null = null;
  for (const e of ctx.store.eventsOfKind("tick.idle-seen", "tick.idle-clear"))
    if (e.data.project === project) newest = e;
  return newest !== null && newest.kind === "tick.idle-seen" ? newest : null;
}

/** True when a session of the project with this role is not gone, and, for `running`, runs. */
function projectUp(ctx: TickCtx, project: string, role: "tl" | "engineer", live: boolean): boolean {
  const rows = ctx.store.listSessions().filter((r) => r.role === role && r.project === project);
  if (live) return rows.some((r) => r.status === "running" || r.status === "waiting-in-hook");
  const newest = rows[rows.length - 1];
  return newest !== undefined && newest.status !== "gone";
}

/**
 * Flags open work that cannot proceed while no Engineer of the project runs, its TL is up and
 * a worker slot is free (or the config lists no machines). Each chain head is named once with its
 * computed reason and the condition that clears it. A `tick.idle-seen` event starts the clock of a
 * spell; a `tick.idle-clear` ends it. The key of the flag holds the seen id, so a spell is told once
 * per level. Nothing is lifted by this rule: every pass recomputes from the records.
 */
export async function idleWork(ctx: TickCtx, project: string, flags: FlagWritten[]): Promise<void> {
  const open = connectionOf(ctx, project);
  if (open === null || open.project === undefined) return;
  const spell = openIdleSpell(ctx, project);
  let blockers: readonly Blocker[] = [];
  const idle = !projectUp(ctx, project, "engineer", true) && projectUp(ctx, project, "tl", false);
  // A failed read is already a `card` error of the stale and milestone rules of this pass; the
  // spell stays as it was.
  const stall = await computeStall(ctx, project, open);
  if (stall === null) return;
  recordNotStarted(ctx, project, stall.blockers, stall.todo);
  // The stall check reads and names a card by its key: a bare number is in every tracker.
  const key = (id: string) => keyIn(open, id);
  const held = new Set(stall.blockers.map((b) => key(b.card)));
  const slotHeld = new Set(
    stall.blockers.filter((b) => b.kind === "slots").map((b) => key(b.card)),
  );
  const idleCards = [...stall.todo, ...stall.started].map(key);
  await observeIdleCards(ctx, project, idleCards, held, { open, slotHeld });
  observeStalls(ctx, project, new Set(stall.heldRunning.map(key)), key);
  await askUnknown(ctx, project, stall.blockers);
  // With no Engineer running, a card that waits for a slot is idle work too: the slots are not in use.
  if (idle) blockers = stall.blockers;
  const first = blockers[0];
  if (first === undefined) {
    if (spell !== null) ctx.store.appendEvent("tick.idle-clear", { project });
    return;
  }
  if (spell === null) {
    ctx.store.appendEvent("tick.idle-seen", { project });
    return;
  }
  const minutes = tickStuckAfterMinutes(ctx.config);
  if (ctx.life.clock.now() - spell.at < minutes * MINUTE_MS) return;
  const flag = recordFlag(ctx, project, {
    card: first.card,
    key: `idle:${project}:${spell.id}`,
    text: idleWorkLine(
      project,
      blockerLines(blockers),
      blockers.map((b) => b.kind),
    ),
    waitMs: minutes * MINUTE_MS,
    levels: emUp(ctx) ? ["em", "owner"] : ["tl", "em", "owner"],
  });
  if (flag !== null) flags.push(flag);
}
