import type { Config } from "../core/config.ts";
import { activeEditBacklog, markEditRestored } from "../core/edit-restore.ts";
import { evidenceApproval } from "../core/spec-evidence.ts";
import type { Store } from "../core/store.ts";
import { admissionRefusalOf } from "../sessions/admit.ts";
import { isParked } from "../tick/park.ts";
import { type CardCache, describeCardError, type OpenConnection } from "./cards.ts";
import { moveStage } from "./stage.ts";

/** True when the current stored text of the card has a passed spec review. */
function passed(store: Store, config: Config, card: string, project: string): boolean {
  return evidenceApproval(store, config, card, project) ?? store.specPassed(card);
}

/**
 * Moves a card back to Todo when a text edit sent it to Backlog, nothing moved it since, no park
 * or hold keeps it, its current stored text has a passed spec review and a spawn would admit it.
 * Returns true when the card moved. A failed send is returned as text; the stored stage is Todo
 * then, and the projection sends it again.
 */
export async function restoreEditedCard(
  cache: CardCache,
  open: OpenConnection,
  config: Config,
  project: string,
  card: string,
): Promise<{ readonly moved: boolean; readonly problem: string | null }> {
  const { store } = cache;
  const none = { moved: false, problem: null };
  if (activeEditBacklog(store, card) === null) return none;
  if (store.cardStage(card) !== "backlog") return none;
  if (isParked(store, card, project, config)) return none;
  if (!passed(store, config, card, project)) return none;
  if (admissionRefusalOf(store, config, project, card) !== null) return none;
  const moved = await moveStage(cache, open, card, "todo", "edit-restore", {
    force: true,
    extra: { actor: "edit-restore" },
  });
  if (!moved.changed) return none;
  markEditRestored(store, card);
  const failure = moved.failure;
  return {
    moved: true,
    problem:
      failure === null ? null : typeof failure === "string" ? failure : describeCardError(failure),
  };
}
