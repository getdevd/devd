import { projectTeams } from "../core/card-namespaces.ts";
import { cardsWithEditBacklog } from "../core/edit-restore.ts";
import { trackerIdOf } from "../core/ids.ts";
import type { Refusal } from "../core/refusal.ts";
import type { EventRow, Store } from "../core/store.ts";
import { admissionRefusalOf, CARD_GAP_CAUSE } from "../sessions/admit.ts";
import { commentCard, keyIn, type OpenConnection } from "../trackers/cards.ts";
import { restoreEditedCard } from "../trackers/edit-restore.ts";
import { moveToBacklog } from "../trackers/stage.ts";
import { connectionOf } from "./finish.ts";
import { activeParks } from "./park.ts";
import { recordError, type TickCtx } from "./pass.ts";

/** The `card.moved` cause of a card that the tick sent back for a refusal. */
const ADMISSION_CAUSE = "admission";

/** The causes of the blockers this step opens, and so the ones it closes when the card is fixed. */
const OWN_CAUSES: readonly string[] = [CARD_GAP_CAUSE, "admit.no-spec-pass", "admit.landed"];

/** The closing fact of an admit blocker of a card that nobody asked to start. */
const NOT_STARTABLE = "card is not startable work";

/** The event of a send-back whose comment is owed: it holds the refusal reason of that move. */
const OWED = "card.comment-owed";

/** The comment of a send-back: the refusal reason of the move, whatever blocker it reuses. */
const commentText = (reason: string): string =>
  `not started: ${reason}. devd sent this card back to Backlog. Move it to Todo when it is fixed.`;

/** The first line of a refusal, as its blocker keeps it: a later line may quote text of the card. */
const reasonOf = (r: Refusal): string => `${r.code}: ${r.detail.split("\n")[0] ?? r.detail}`;

/**
 * Runs the admission check of a spawn on each Todo card of the project. A refused card goes back
 * to Backlog with one comment and no blocker: a card in Backlog cannot start, so a blocker has no
 * work to hold. An open admit blocker of a card in Backlog or parked is closed here. A fixed card
 * stays in Todo and closes its blocker.
 */
export async function refuseTodo(ctx: TickCtx, project: string): Promise<void> {
  const open = connectionOf(ctx, project);
  if (open === null) return;
  const { store } = ctx;
  // A card that an edit sent to Backlog and a spec review passed is Todo before the check below.
  await restoreEdited(ctx, project);
  // Before the check below, so that a parked card with a ready text closes with this fact.
  closeUnstartable(ctx, project, open.name);
  for (const row of store.readyTrackerCards()) {
    if (row.connection !== open.name) continue;
    const card = keyIn(open, row.linear_id);
    if (store.cardStage(card) !== "todo" || !ownedBy(ctx, project, row.connection, card)) continue;
    const refusal = admissionRefusalOf(store, ctx.config, project, card);
    if (refusal === null) settle(ctx, card);
    else await refuse(ctx, open, project, card, refusal);
  }
  // The cards that the loop just sent back are in Backlog now.
  closeUnstartable(ctx, project, open.name);
  // A comment that failed to post is sent again: the card already left Todo.
  await resend(ctx, open, project);
}

/**
 * Closes each open admit blocker of the project whose card is in Backlog, parked, or outside the
 * scope `owns` of the connection, the rule that every write of devd uses. No step checks such a
 * card, so its refusal would stay open for good. The close changes the store only: it writes no
 * comment and no move.
 */
function closeUnstartable(ctx: TickCtx, project: string, connection: string): void {
  const { store } = ctx;
  const parks = activeParks(store);
  for (const b of store.listBlockers()) {
    if (b.project !== project || b.state === "closed" || !b.cause.startsWith("admit.")) continue;
    if (
      store.cardStage(b.card) === "backlog" ||
      parks.has(b.card) ||
      !store.inScope(b.card, connection)
    )
      store.closeBlocker(b.id, NOT_STARTABLE, "self");
  }
}

/**
 * Posts the comment of each send-back of the project that is still owed. A send-back keeps an owed
 * event with its reason, so a comment that failed to post is sent again on a later pass.
 */
async function resend(ctx: TickCtx, open: OpenConnection, project: string): Promise<void> {
  const { store } = ctx;
  const cards = new Set<string>();
  for (const e of store.eventsOfKind(OWED))
    if (typeof e.data.card === "string") cards.add(e.data.card);
  for (const card of cards) {
    // The first send reads only cards in scope. A card outside it gets no write, and the
    // refusal of one is no card error. The store answers without a refused-write event.
    if (!store.inScope(card, open.name) || !ownedBy(ctx, project, open.name, card)) continue;
    await deliver(ctx, open, project, card);
  }
}

/**
 * True when the project is the first one on the card's connection whose teams hold its id prefix: the store keeps
 * no project for a tracker card, and a connection can serve several projects.
 */
function ownedBy(ctx: TickCtx, project: string, connection: string, card: string): boolean {
  const id = trackerIdOf(card);
  const prefix = id.slice(0, id.lastIndexOf("-"));
  const first = Object.entries(ctx.config.projects ?? {}).find(
    ([name, p]) => p.connection === connection && projectTeams(ctx.config, name).includes(prefix),
  )?.[0];
  return first === project;
}

/** Closes the open blockers of this step on a card that now passes. */
function settle(ctx: TickCtx, card: string): void {
  for (const b of ctx.store.listBlockers({ card }))
    if (OWN_CAUSES.includes(b.cause)) ctx.store.closeBlocker(b.id, "settled", "tl-fix");
}

/**
 * Sends the card back to Backlog and owes one comment with the reason. It opens no blocker.
 */
async function refuse(
  ctx: TickCtx,
  open: OpenConnection,
  project: string,
  card: string,
  refusal: Refusal,
): Promise<void> {
  const { store } = ctx;
  const cache = { store, clock: ctx.life.clock };
  const moved = await moveToBacklog(cache, open, card, ADMISSION_CAUSE);
  if (!moved.ok) {
    // A failed send leaves the stored stage at Backlog; put it back so the next pass tries again.
    // A refusal (a live Engineer) changed nothing.
    if (moved.error.kind !== "refused" && store.cardStage(card) === "backlog")
      store.setCardStage(card, "backlog", "todo", "admission-retry");
    return;
  }
  // The reason is stored before the post: a retry sends it even when the card is fixed by then.
  store.appendEvent(OWED, { card, cause: ADMISSION_CAUSE, reason: reasonOf(refusal) });
  await deliver(ctx, open, project, card);
}

/**
 * True when the blocker has its comment: a `card.commented` event with its id, or an older one
 * with no id that is newer than the event that opened the blocker.
 */
function commented(store: Store, card: string, blocker: number): boolean {
  if (store.eventExists("card.commented", { card, blocker })) return true;
  const opened = store.eventWhere("blocker.opened", { blocker }, "oldest");
  const newest = store.eventWhere("card.commented", { card, cause: ADMISSION_CAUSE }, "newest");
  return (
    opened !== null && newest !== null && newest.data.blocker === undefined && newest.id > opened.id
  );
}

/**
 * True when the send-back already has its comment: its blocker (the owed event's, or the open
 * one when a move has no owed event) is commented; a send-back with no blocker id keeps the old
 * rule, a `card.commented` event newer than its anchor.
 */
function said(store: Store, card: string, anchor: EventRow, blocker: number | undefined): boolean {
  if (blocker !== undefined) return commented(store, card, blocker);
  const last = store.eventWhere("card.commented", { card, cause: ADMISSION_CAUSE }, "newest");
  return last !== null && last.id > anchor.id;
}

/**
 * Posts the comment of the newest send-back of a card once: the `card.commented` event that
 * records the post is newer than the owed event of the move, so a second pass sends none. A move
 * from before the owed event existed has none; its anchor is the move and its reason is `older`.
 */
async function deliver(
  ctx: TickCtx,
  open: OpenConnection,
  project: string,
  card: string,
  older?: string,
  openBlockerId?: number,
): Promise<void> {
  const { store } = ctx;
  const owed = store.eventWhere(OWED, { card }, "newest");
  const anchor = owed ?? store.eventWhere("card.moved", { card, cause: ADMISSION_CAUSE }, "newest");
  const reason = owed === null ? older : owed.data.reason;
  if (anchor === null || typeof reason !== "string") return;
  const blocker = typeof anchor.data.blocker === "number" ? anchor.data.blocker : undefined;
  if (said(store, card, anchor, blocker ?? (owed === null ? openBlockerId : undefined))) return;
  const posted = await commentCard(open, card, commentText(reason));
  if (posted.ok)
    store.appendEvent("card.commented", {
      card,
      cause: ADMISSION_CAUSE,
      reason,
      ...(blocker === undefined ? {} : { blocker }),
    });
  else recordError(ctx, project, card, "card", "the comment of a refused card did not post");
}

/**
 * Returns each card of the project that a text edit sent to Backlog to Todo once its stored text
 * has a passed spec review. The `devd review spec` call does the same at once; this pass covers a
 * PASS that came by another way.
 */
async function restoreEdited(ctx: TickCtx, project: string): Promise<void> {
  const open = connectionOf(ctx, project);
  if (open === null) return;
  const cache = { store: ctx.store, clock: ctx.life.clock };
  for (const record of cardsWithEditBacklog(ctx.store)) {
    const card = String(record.data.card);
    if (record.data.connection !== open.name || record.data.project !== project) continue;
    const done = await restoreEditedCard(cache, open, ctx.config, project, card);
    if (done.problem !== null) recordError(ctx, project, card, "card", done.problem);
  }
}
