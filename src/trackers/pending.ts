import type { Clock } from "../core/clock.ts";
import { err, ok, type Result } from "../core/result.ts";
import type { Store } from "../core/store.ts";
import { type CardAccess, type CardError, describeCardError, readCard } from "./cards.ts";

/**
 * A card's text for a gate: from the tracker with a key, from the saved text without one.
 * With `refresh`, a keyed read also saves the text when it differs from the saved copy,
 * and a failed read falls back to the saved copy with one warning line.
 */
export async function readCardText(
  store: Store,
  access: CardAccess,
  id: string,
  refresh?: { readonly clock: Clock; readonly warn: (line: string) => void },
): Promise<Result<{ title: string; description: string; state: string | null }, CardError>> {
  if ("tracker" in access) {
    const read = await readCard(access, id);
    if (refresh === undefined) {
      return read.ok ? ok({ ...read.value, state: read.value.state.name }) : read;
    }
    const stored = store.getCardText(id, access.name);
    if (!read.ok) {
      if (stored === null) return read;
      const reason = describeCardError(read.error).replace(/\r?\n/g, " ");
      refresh.warn(
        `could not reach the tracker for card ${id} (${reason}); using the card text saved at ${new Date(stored.saved_at).toISOString()}`,
      );
      return ok({ title: stored.title, description: stored.description, state: null });
    }
    const { title, description } = read.value;
    if (stored === null || stored.title !== title || stored.description !== description) {
      store.saveCardText({
        card_id: id,
        connection: access.name,
        title,
        description,
        saved_at: refresh.clock.now(),
      });
    }
    return ok({ ...read.value, state: read.value.state.name });
  }
  const saved = store.getCardText(id, access.name);
  if (saved === null) return err({ kind: "no-card-text", card: id });
  return ok({ title: saved.title, description: saved.description, state: null });
}
