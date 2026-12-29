/**
 * Real run of the landed-check pass of the tick (not a stub of it) on a temporary store, over 3
 * passes: a Canceled card and a Todo card hold criteria that do not parse. Only the Todo card
 * opens a card-error blocker.
 * Command: bun test test/unit/tick/canceled-card-error-pass.test.ts
 */
import { expect, test } from "bun:test";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { FAILURE_PASSES } from "../../../src/tick/blocker.ts";
import { C1, world } from "../../helpers/verify-landed-world.ts";

const BAD =
  "## Acceptance criteria\n\nC1 | kind: unit | assert: A.\n**2.** [post-deploy] Staging.\n";

test("3 passes: a card-error blocker for the Todo card only", async () => {
  const w = world(C1, null);
  const cards: [string, string][] = [
    ["A-1", "Canceled"],
    ["B-1", "Todo"],
  ];
  for (const [card, state] of cards) {
    w.store.saveCardText({
      card_id: LinearId.parse(card),
      connection: "c",
      title: "T",
      description: BAD,
      saved_at: 2,
    });
    w.store.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse(card),
      title: "T",
      state_id: state,
      state_name: state,
      url: "u",
      refreshed_at: 1,
    });
  }
  w.engineer();
  w.land(C1);
  // The second card lands in the same project with its own Engineer row.
  w.store.recordMerge({
    card_id: CardId.parse("B-1"),
    repo: w.ctx.config.projects?.p?.repo ?? "",
    merge_time: 1,
    card_class: "1-3",
  });
  w.store.appendEvent("card.landed", {
    card: "B-1",
    connection: "c",
    seq: 1,
    commit: C1,
    repos: [],
  });
  w.store.recordLanding(CardId.parse("B-1"), C1);
  for (let i = 0; i < FAILURE_PASSES; i++) {
    w.store.beginPass("p");
    await w.run();
    w.store.endPass("p");
  }
  const blockers = w.store.listBlockers().map((b) => `${b.card}:${b.cause}`);
  console.log("blockers:", JSON.stringify(blockers));
  expect(blockers).toEqual(["B-1:card-error.card"]);
  expect(w.store.cardFailureStreak("A-1", "card")).toBe(0);
});
