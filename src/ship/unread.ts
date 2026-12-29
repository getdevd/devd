import { engineerName, storedKey } from "../core/ids.ts";
import type { Store } from "../core/store.ts";

/**
 * The ids of the unacked actionable messages to the card's Engineer session. An actionable
 * message is from the owner, an ask or a reply; a tell without a reply is a status note.
 */
export function unreadActionable(store: Store, card: string): number[] {
  const name = engineerName(storedKey(card));
  const addrs = [
    name,
    ...store
      .listSessions()
      .filter((s) => s.name === name)
      .map((s) => s.session_id),
  ];
  return store
    .pendingMessages(addrs)
    .filter((m) => m.from_addr === "owner" || m.type === "ask" || m.reply_to !== null)
    .map((m) => m.id);
}
