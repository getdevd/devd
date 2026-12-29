import { textSha } from "../core/card-state.ts";
import { cardRevsFold } from "../core/folds/card-revs.ts";
import { engineerName, storedKey } from "../core/ids.ts";
import type { Store } from "../core/store.ts";
import { parentOf } from "../messages/address.ts";

export const hashOf = textSha;

/** The text revision of the card, as `card_state` stores it: 0 when no text was saved. */
export function cardRevision(store: Store, card: string): number {
  return store.cardState(card)?.text_rev ?? 0;
}

/** The stamp the card's Engineer read last: 0 when it never recorded one. */
export function engineerRevision(store: Store, card: string): number {
  return store.fold(cardRevsFold).byCard.get(card)?.read ?? 0;
}

/** Who made a card write: the actor name, its session id and the command. */
export type CardActor = { readonly actor: string; readonly session: string | null };

/**
 * The calling session's own identity, read from the store and never from an argument. A call
 * with no session, or one the store does not know, is `unknown`.
 */
export function actorOf(
  store: Store,
  env: Readonly<Record<string, string | undefined>>,
): CardActor {
  const id = env.DEVD_SESSION_ID || env.DEVD_HANDOFF_SESSION_ID || "";
  const row = id === "" ? null : store.getSession(id);
  if (row === null) return { actor: "unknown", session: null };
  const project = row.project ?? "";
  let actor: string;
  if (row.role === "tl") actor = `tl:${project}`;
  else if (row.role === "engineer") actor = engineerName(storedKey(row.card_id ?? ""));
  else actor = row.role;
  return { actor, session: row.session_id };
}

/** What a text revision records about its author. `proposer` is set when a proposal was applied. */
export type EditBy = CardActor & { readonly command: string; readonly proposer?: string };

/**
 * Records who edited the card text: one `card.text-rev` event when the new text differs from the
 * saved text `before`. The number of the revision is the stored `text_rev`, which the save of the
 * text raised. Returns true when an event was written. `by` is stored on the event.
 */
export function recordCardEdit(
  store: Store,
  card: string,
  text: { readonly title: string; readonly description: string },
  before: { readonly title: string; readonly description: string } | null,
  by?: EditBy,
): boolean {
  const next = hashOf(text.title, text.description);
  if (before !== null && hashOf(before.title, before.description) === next) return false;
  store.appendEvent("card.text-rev", {
    card,
    hash: next,
    rev: cardRevision(store, card),
    ...(by === undefined
      ? {}
      : {
          actor: by.actor,
          session: by.session,
          command: by.command,
          ...(by.proposer === undefined ? {} : { proposer: by.proposer, accepter: by.actor }),
        }),
  });
  return true;
}

/**
 * Records that the Engineer of the card read the text at the card's current stamp. With the
 * text it read, the read also keeps that text's hash, which `devd ship` compares.
 */
export function recordEngineerRead(
  store: Store,
  card: string,
  text?: { readonly title: string; readonly description: string },
): void {
  store.appendEvent("card.text-read", { card, rev: cardRevision(store, card) });
  if (text !== undefined)
    store.appendEvent("card.text-snapshot", { card, hash: hashOf(text.title, text.description) });
}

/** Drops the Engineer's kept read, so its next ship call asks for a read of the card. */
export function clearEngineerSnapshot(store: Store, card: string): void {
  store.appendEvent("card.text-snapshot", { card, hash: "" });
}

/** The hash of the text the Engineer read last; null when no read kept one. */
export function engineerReadHash(store: Store, card: string): string | null {
  let hash: string | null = null;
  for (const e of store.eventsOfKind("card.text-snapshot"))
    if (e.data.card === card && typeof e.data.hash === "string") hash = e.data.hash;
  return hash;
}

/**
 * Rule: tells a running Engineer once per stamp to reread the card when the card's stamp is
 * newer than the one it read. A card with no running Engineer gets no tell. The Engineer is
 * not stopped.
 */
export function tellStaleReaders(ctx: { readonly store: Store }): void {
  const revs = ctx.store.fold(cardRevsFold);
  const running = new Set(ctx.store.runningSessions().map((r) => r.name));
  for (const card of revs.cards) {
    if (!running.has(engineerName(storedKey(card)))) continue;
    const rev = cardRevision(ctx.store, card);
    if (rev <= (revs.byCard.get(card)?.read ?? 0)) continue;
    ctx.store.sendOnce(
      "card.reread-told",
      { key: `${card}:${rev}`, card },
      {
        kind: "card-reread",
        type: "message",
        to: engineerName(storedKey(card)),
        text: `The text of ${card} changed after you read it. Run \`devd card show ${card} --body\` to reread it.`,
      },
    );
  }
}

/** True when `from` is the parent of the card's current Engineer session, or the EM. */
export function isParentSender(store: Store, card: string, from: string): boolean {
  const addr = engineerName(storedKey(card));
  const session = store.liveSessions().find((r) => r.name === addr);
  const parent = parentOf(session ?? null);
  const sender = store.getSession(from)?.name ?? from;
  return sender === "em" || (parent !== null && sender === parent);
}

/** True when the card's Engineer has an unacknowledged message from its parent or the EM. */
export function parentMessageUnacked(store: Store, card: string): boolean {
  const addr = engineerName(storedKey(card));
  // Only the current session: a gone one cannot ack what was sent to it.
  const sessions = store.liveSessions().filter((r) => r.name === addr);
  const owned = [addr, ...sessions.map((r) => r.session_id)];
  return store.pendingMessages(owned).some((m) => isParentSender(store, card, m.from_addr));
}

/**
 * True when unread messages hold the row. On a cap block, a reply to the gone Engineer does not
 * hold it: the cap recovery leaves the reply stored and unread.
 */
export function unreadHolds(
  store: Store,
  row: Record<string, unknown>,
  session: {
    readonly session_id: string;
    readonly name: string;
    readonly exit_reason?: string | null;
  },
  cap: boolean,
): boolean {
  if (typeof row.unread_count !== "number" || row.unread_count <= 0) return false;
  // Tick owns one wall-time recovery. Mail must remain pending for the resumed Engineer,
  // not prevent the only process that can read it from starting. Check stored state too.
  if (
    row.attention === "gone" &&
    row.exit_reason === "wall-time" &&
    session.exit_reason === "wall-time"
  )
    return false;
  if (!cap) return true;
  const pending = store.pendingMessages([session.session_id, session.name]);
  return pending.length === 0 || pending.some((m) => m.reply_to === null);
}
