import { HQ_MACHINE } from "../core/config.ts";
import type { SessionRow, Store } from "../core/store.ts";

export const LOCAL_SUPERVISION = "session.local-supervision";

/** Only a local Engineer reserved by the operator's single-card run has this parent. */
export function supervisedCard(store: Store, row: SessionRow | null): string | null {
  if (
    row?.role !== "engineer" ||
    row.machine !== HQ_MACHINE ||
    row.card_id === null ||
    row.project === null
  )
    return null;
  return store.eventExists(LOCAL_SUPERVISION, {
    session: row.session_id,
    card: row.card_id,
    project: row.project,
  })
    ? row.card_id
    : null;
}

/** The most recent builder owns the card's handoff until another builder replaces it. */
export function hasLocalSupervisor(store: Store, project: string, card: string): boolean {
  // Only a card with a record of an operator run can have a supervisor, so the records come first
  // (one read per state of the store) and the sessions of every other card are never read.
  const recorded = store
    .eventsOfKind(LOCAL_SUPERVISION)
    .some((e) => e.data.card === card && e.data.project === project);
  if (!recorded) return false;
  const builder = store
    .engineerSessionsOfCard(card, project)
    .findLast((row) => row.verifier !== true && row.tester !== true);
  return supervisedCard(store, builder ?? null) === card;
}
