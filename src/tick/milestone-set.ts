import type { MessageKind } from "../core/message-kinds.ts";
import {
  describeCardError,
  inOpenProject,
  listBacklog,
  listCards,
  listOutsideBlocks,
  milestoneMatches,
  milestoneSetOf,
  type OpenConnection,
} from "../trackers/cards.ts";
import { connectionOf } from "./finish.ts";
import { recordError, type TickCtx } from "./pass.ts";

/** True when an event of this kind already holds this key. */
function told(ctx: TickCtx, kind: string, key: string): boolean {
  return ctx.store.eventsOfKind(kind).some((e) => e.data.key === key);
}

/** Tells the EM one line and records the event that stops a repeat; false when the tell failed. */
async function tellOnce(
  ctx: TickCtx,
  project: string,
  kind: string,
  key: string,
  line: string,
  messageKind: MessageKind,
): Promise<void> {
  const res = await ctx.tell(["tell", "em", line], undefined, undefined, messageKind);
  if (res.exitCode !== 0) {
    recordError(
      ctx,
      project,
      null,
      "record",
      `tell em failed (exit ${res.exitCode}): ${(res.stderr || res.stdout).trim()}`,
    );
    return;
  }
  ctx.store.appendEvent(kind, { project, key });
}

/** The names of the set that hold no open card (any state but Done, Backlog included). */
async function emptyMilestones(
  ctx: TickCtx,
  project: string,
  open: OpenConnection,
  set: readonly string[],
  list: typeof listCards,
): Promise<string[] | null> {
  const cache = { store: ctx.store, clock: ctx.life.clock };
  const listed = await list(cache, open, false);
  const backlog = await listBacklog(cache, open);
  for (const r of [listed, backlog]) {
    if (!r.ok) {
      recordError(ctx, project, null, "card", describeCardError(r.error));
      return null;
    }
  }
  if (!listed.ok || !backlog.ok) return null;
  const { done } = open.connection.states;
  const cards = [...listed.value.filter((c) => c.state !== done), ...backlog.value].filter((c) =>
    inOpenProject(open, c.project),
  );
  return set.filter((name) => !cards.some((c) => milestoneMatches(c.milestone, name)));
}

/** One set milestone: tells the EM once when it is empty, and re-arms the tell when it fills. */
async function noticeEmpty(
  ctx: TickCtx,
  project: string,
  name: string,
  isEmpty: boolean,
): Promise<void> {
  const key = `${project}:${name}`;
  const seen = told(ctx, "tick.milestone-empty", key);
  const cleared =
    ctx.store
      .eventsOfKind("tick.milestone-empty", "tick.milestone-empty-clear")
      .filter((e) => e.data.key === key)
      .at(-1)?.kind === "tick.milestone-empty-clear";
  if (isEmpty && (!seen || cleared))
    await tellOnce(
      ctx,
      project,
      "tick.milestone-empty",
      key,
      `devd tick: ${project} milestone "${name}" of the working set has no open card. ` +
        `Add cards to it, or drop it with devd milestone drop.`,
      "milestone-empty",
    );
  else if (!isEmpty && seen && !cleared)
    ctx.store.appendEvent("tick.milestone-empty-clear", { project, key });
}

/** Tells the EM once for each ready card that waits on an open card outside the set. */
async function noticeBlocks(ctx: TickCtx, project: string, open: OpenConnection): Promise<void> {
  const blocks = await listOutsideBlocks(ctx.store, open);
  if (!blocks.ok) {
    recordError(ctx, project, null, "card", describeCardError(blocks.error));
    return;
  }
  for (const b of blocks.value) {
    const key = `${project}:${b.card}:${b.blocker}`;
    if (told(ctx, "tick.outside-blocker", key)) continue;
    await tellOnce(
      ctx,
      project,
      "tick.outside-blocker",
      key,
      `devd tick: ${project} ready card ${b.card} waits for ${b.blocker}, which is outside the ` +
        `working set of milestones. Add its milestone with devd milestone add, or move the card.`,
      "outside-blocker",
    );
  }
}

/**
 * Tells the EM once when a milestone of the project's set has no open card, and once for each
 * ready card that waits on an open card outside the set. A milestone that gets a card again
 * can be told again. This replaces the stuck-milestone flag for an empty milestone.
 */
export async function milestoneSetNotices(
  ctx: TickCtx,
  project: string,
  list: typeof listCards = listCards,
): Promise<void> {
  const open = connectionOf(ctx, project);
  if (open === null) return;
  const set = milestoneSetOf(ctx.store, open);
  if (set.length === 0) return;
  const empty = await emptyMilestones(ctx, project, open, set, list);
  if (empty !== null)
    for (const name of set) await noticeEmpty(ctx, project, name, empty.includes(name));
  await noticeBlocks(ctx, project, open);
}
