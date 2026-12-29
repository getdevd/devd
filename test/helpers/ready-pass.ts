import type { Store } from "../../src/core/store.ts";
import type { FakeTracker } from "./fake-tracker.ts";
import { seedSpecState } from "./spec-pass.ts";

/**
 * Makes each card that a fixture puts in the ready state a card that can start: `put` adds a
 * PASS spec review for a ready-state card that has no review row yet. A ready card with no PASS
 * is a card to groom, so a fixture that means "ready" must hold the review.
 */
export function passReadyCards(store: Store, fake: FakeTracker, ready: string): void {
  const put = fake.put.bind(fake);
  fake.put = (id, stateName, title, description, ...rest) => {
    put(id, stateName, title, description, ...rest);
    if (stateName !== ready || store.specReviewsForCard(id).length > 0) return;
    store.addSpecReview({
      card_id: id,
      round: 1,
      verdict: "PASS",
      reply: "fixture: the card is ready",
      draft_sha256: "fixture",
      draft: null,
    });
    seedSpecState(store, id, "PASS", description ?? "", title ?? `card ${id}`);
  };
}
