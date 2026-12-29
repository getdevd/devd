import type { TickCtx } from "./pass.ts";

/**
 * Rule: gives each landed card that has no `landing_state` row its row, once. A card with no
 * verdict opens at `verifying/landed`; a card with a verdict is carried on to the state that
 * verdict gives. A card with a `card.done` gets no row. A card that has a row is not read again.
 */
export function adoptLandedCards(ctx: Pick<TickCtx, "store">): void {
  for (const { card, commit, verdict } of ctx.store.landedCardsToAdopt()) {
    ctx.store.openLandedCard(card, commit);
    if (verdict === null) continue;
    if (verdict !== "PASS") ctx.store.claimLandedCard(card, commit, "adopted");
    ctx.store.closeLandedCard(card, commit, verdict);
  }
}
