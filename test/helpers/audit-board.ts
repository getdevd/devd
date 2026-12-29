/** A fake live tracker for the audit's ready-no-engineer check, with the spec PASS the tick needs. */
import { createHash } from "node:crypto";
import { LinearId } from "../../src/core/ids.ts";
import type { Store } from "../../src/core/store.ts";
import { FakeTracker, fakeFactory } from "./fake-tracker.ts";
import { seedSpecState } from "./spec-pass.ts";
import { GROOMED } from "./tl-wake-world.ts";
import { tempDir } from "./tmp.ts";

const STATES = [
  { id: "s-back", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

/** The tracker, the env and the factory of connection `c`, whose key variable is `key`. */
export function auditBoard(store: Store, key = "KEY") {
  const fake = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: fake });
  const env = { HOME: tempDir(), [key]: "k" };
  /** Puts the card live in `state`; a Todo card also gets a passed spec review. */
  const put = (card: string, state = "Todo", description = GROOMED) => {
    fake.put(card, state, "t", description);
    if (state === "Todo") {
      store.addSpecReview({
        card_id: card,
        round: store.specReviewsForCard(card).length + 1,
        verdict: "PASS",
        reply: "",
        draft_sha256: createHash("sha256").update(description).digest("hex"),
        draft: null,
      });
      seedSpecState(store, card, "PASS", description);
    }
  };
  /** The stored copy of the card, as the last tracker read left it. */
  const stored = (card: string, state = "Todo") =>
    store.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse(card),
      title: "t",
      state_id: "s",
      state_name: state,
      url: "u",
      refreshed_at: 0,
    });
  return { fake, factory, env, put, stored };
}
