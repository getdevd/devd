import { readFileSync } from "node:fs";
import { FakeClock } from "../../src/core/clock.ts";
import { Store } from "../../src/core/store.ts";

/**
 * Saves the text of a draft file as the stored text of the card, as the sync of a tracker card
 * leaves it: the spec review of a draft that is the stored text reads the card's stored state.
 */
export function storeDraft(dbPath: string, card: string, draftPath: string): void {
  const opened = Store.open(dbPath, new FakeClock(1));
  if (!opened.ok) throw new Error(`store did not open: ${opened.error.kind}`);
  try {
    opened.value.saveCardText({
      card_id: card,
      connection: "draft",
      title: "t",
      description: readFileSync(draftPath, "utf8"),
      saved_at: 1,
    });
  } finally {
    opened.value.close();
  }
}
