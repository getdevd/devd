import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { textSha } from "../../src/core/card-state.ts";
import type { Store } from "../../src/core/store.ts";
import type { FakeTracker } from "./fake-tracker.ts";

/** Card text that passes the content checks of a start: numbered criteria with a valid record. */
export const VALID_CARD_TEXT =
  "## Goal\n\nDo it.\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: it works\n";

/**
 * Puts the card's spec gate in the state a spec review leaves: the card holds a saved text, and
 * the verdict applies to its current revision. A text that differs from the saved one is saved
 * first, as a card edit would.
 */
export function seedSpecState(
  store: Store,
  card: string,
  verdict: "PASS" | "FAIL",
  text?: string,
  title?: string,
): void {
  const saved = store.latestCardText(card);
  if (
    saved === null ||
    (text !== undefined && saved.description !== text) ||
    (title !== undefined && saved.title !== title)
  )
    store.saveCardText({
      card_id: card,
      connection: saved?.connection ?? "fixture",
      title: title ?? saved?.title ?? `card ${card}`,
      description: text ?? saved?.description ?? "",
      saved_at: saved?.saved_at ?? 0,
    });
  const state = store.cardState(card);
  if (state !== null) store.applySpecVerdict(card, state.text_rev, verdict);
}

/** Stores a PASS spec review for the card, as the TL's `devd review spec` leaves it. */
export function passSpec(store: Store, card: string, round = 1): void {
  store.addSpecReview({
    card_id: card,
    round,
    verdict: "PASS",
    reply: "",
    draft_sha256: "0".repeat(64),
    draft: null,
  });
  seedSpecState(store, card, "PASS");
}

/** Makes every card the tracker puts in `Todo` carry a PASS spec review in the store `open` returns. */
export function passTodoCards(fake: FakeTracker, open: <T>(body: (s: Store) => T) => T): void {
  const put = fake.put.bind(fake);
  fake.put = (...args: Parameters<FakeTracker["put"]>) => {
    // A Todo card with no text gets text that a start would admit; the tick sends back one it would refuse.
    if (args[1] === "Todo" && (args[3] ?? "") === "") args[3] = VALID_CARD_TEXT;
    if (args[1] === "Todo")
      open((s) => specPass(s, args[0], args[3] ?? "", args[2] ?? `card ${args[0]}`));
    return put(...args);
  };
}

/** An explicit approved-spec fixture, never used by production admission. */
export function specPass(store: Store, card: string, text: string, title?: string): void {
  store.addSpecReview({
    card_id: card,
    round: store.specReviewsForCard(card).length + 1,
    verdict: "PASS",
    reply: "VERDICT: PASS",
    draft: text,
    draft_sha256: createHash("sha256").update(text).digest("hex"),
  });
  seedSpecState(store, card, "PASS", text, title);
}

/**
 * Makes the card's current revision the one that a tracker text has: the stored state is
 * `ready/queued` for the hash of that title and description. A later save of that text changes
 * nothing, so a resume that refreshes the saved copy is admitted. The saved copy is not touched.
 */
export function approveTrackerText(
  dbPath: string,
  card: string,
  title: string,
  description: string,
): void {
  const db = new Database(dbPath, { strict: true });
  try {
    db.query(
      "UPDATE card_state SET state = 'ready', substate = 'queued', spec_rev = text_rev, text_sha = $sha WHERE card_id = $card",
    ).run({ sha: textSha(title, description), card });
  } finally {
    db.close();
  }
}
