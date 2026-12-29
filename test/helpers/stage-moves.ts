import type { Store } from "../../src/core/store.ts";
import { cardsToProject } from "../../src/trackers/stage.ts";

/** Stores the stage a card moves to, as a command does: the projection sends it later. */
export function queueMove(
  store: Store,
  connection: string,
  card: string,
  state: "ready" | "in_progress" | "in_review" | "done" | "canceled",
): void {
  const to = state === "ready" ? "todo" : state;
  store.setCardStage(card, store.cardStage(card), to, "test", { connection });
}

/** The cards whose stored stage the tracker has not been told, or showed differently. */
export function pendingMoves(store: Store): { card: string; connection: string }[] {
  return cardsToProject(store);
}
