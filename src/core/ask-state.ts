import type { MessageRow, Store } from "./store.ts";

/** The life of an ask, derived from its columns and its replies; never stored. */
export type AskState = "open" | "answered" | "applied" | "expired";

/**
 * `applied` when `applied_at` is set; else `expired` when it closed as expired; else
 * `answered` when a reply row exists (`reply_to` is the ask id); else `open`. A legacy ask
 * (null `ask_kind`) has no deadline, so this card never expires it.
 */
function stateOf(ask: MessageRow, replied: boolean): AskState {
  if (ask.applied_at != null) return "applied";
  if (ask.closed_at != null && ask.close_reason === "expired") return "expired";
  return replied ? "answered" : "open";
}

/** The state of the ask `id`, or null when it is no ask. */
export function askState(store: Store, id: number): AskState | null {
  const ask = store.getMessage(id);
  return ask === null || ask.type !== "ask" ? null : stateOf(ask, store.hasReplyRow(id));
}
