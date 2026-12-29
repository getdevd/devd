import { LinearId } from "../../src/core/ids.ts";
import type { Store } from "../../src/core/store.ts";

/** Valid offline input for launch fixtures; never replaces text a test deliberately saved. */
export function cacheLaunchCard(store: Store, card: string, at: number): void {
  const id = LinearId.safeParse(card);
  if (!id.success || store.latestCardText(card) !== null) return;
  store.saveCardText({
    card_id: id.data,
    connection: "fixture",
    title: "Launch fixture",
    description:
      "## Acceptance criteria\nC1 | kind: pre-merge | assert: lifecycle placement works\n",
    saved_at: at,
  });
}
