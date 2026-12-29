import type { EventRow, Store } from "./store.ts";

/**
 * The restore record of a card that a text edit sent from Todo to Backlog. The edit writes it;
 * a PASS of the stored text lets `restoreEditedCard` move the card back. The record is void
 * once the card moves again, is parked, or was restored. Events carry it, so a record stays
 * when the edit fails to save the text.
 */
const EDIT_BACKLOGGED = "card.edit-backlogged";
const EDIT_VOIDED = "card.edit-voided";
const EDIT_RESTORED = "card.edit-restored";
/** A later event of these kinds ends the record: another stage move, or a park. */
const ENDING: readonly string[] = [EDIT_VOIDED, EDIT_RESTORED, "card.moved", "card.parked"];

/** Writes the record. Call it right after the edit moved the card to Backlog. */
export function recordEditBacklog(
  store: Store,
  card: string,
  where: { readonly connection: string; readonly project?: string | undefined },
): void {
  store.appendEvent(EDIT_BACKLOGGED, {
    card,
    connection: where.connection,
    project: where.project ?? null,
  });
}

/** The record that still holds for the card, or null. */
export function activeEditBacklog(store: Store, card: string): EventRow | null {
  const events = store.cardEventsOfKind(card, EDIT_BACKLOGGED, ...ENDING);
  const record = events.findLast((e) => e.kind === EDIT_BACKLOGGED);
  if (record === undefined) return null;
  return events.some((e) => e.id > record.id) ? null : record;
}

/** A person moved the card on purpose (a `card move`, even a no-op one): the record ends. */
export function voidEditBacklog(store: Store, card: string): void {
  if (activeEditBacklog(store, card) !== null) store.appendEvent(EDIT_VOIDED, { card });
}

/** The record is used: the card went back to Todo. */
export function markEditRestored(store: Store, card: string): void {
  store.appendEvent(EDIT_RESTORED, { card });
}

/** The cards that hold a record now, with the record. */
export function cardsWithEditBacklog(store: Store): EventRow[] {
  const seen = new Set<string>();
  const out: EventRow[] = [];
  for (const e of store.eventsOfKind(EDIT_BACKLOGGED)) {
    const card = e.data.card;
    if (typeof card !== "string" || seen.has(card)) continue;
    seen.add(card);
    const active = activeEditBacklog(store, card);
    if (active !== null) out.push(active);
  }
  return out;
}
