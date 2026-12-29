import { LinearId, trackerIdOf } from "../../src/core/ids.ts";
import type { Store } from "../../src/core/store.ts";

/**
 * Caches `card` as In Progress. Recovery reads the cached card row before it resumes an
 * Engineer, so a test that models a known-open card seeds it with this. A test of a card
 * with no cached row does not call it.
 */
function seedOpenCard(store: Store, card: string, at = 1): void {
  const id = LinearId.safeParse(trackerIdOf(card));
  // A card id the tracker could not hold has no cached row to model.
  if (!id.success) return;
  store.upsertTrackerCard({
    connection: "c",
    linear_id: id.data,
    title: "t",
    state_id: "s",
    state_name: "In Progress",
    url: "u",
    refreshed_at: at,
  });
}

/** Inserts the session and, for an Engineer, caches its card as In Progress: a known-open fixture. */
export function insertOpen(store: Store, row: Parameters<Store["insertSession"]>[0]): void {
  store.insertSession(row);
  if (row.role === "engineer" && row.card_id) seedOpenCard(store, row.card_id);
}
