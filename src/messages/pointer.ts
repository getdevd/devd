/** The longest sender name, in characters, that the typed pointer keeps. */
const POINTER_SENDER_MAX = 100;

/** The most message ids one typed pointer names; the rest are counted. */
const POINTER_IDS_MAX = 8;

/** The most senders one typed pointer names. */
const POINTER_SENDERS_MAX = 3;

/** The part of the store that maps a session id to its row. */
export type SessionLookup = {
  getSession(id: string): { readonly name: string } | null;
};

/**
 * The role address (`tl:devd`, `eng:ABC-12`, `em`) of a sender. A session id maps to the name
 * of its row; a role address, the owner and an unknown id stay as given.
 */
export function senderRole(store: SessionLookup, sender: string): string {
  return store.getSession(sender)?.name ?? sender;
}

/** A sender cleaned of control characters and cut, so the line stays typable. */
function cleanSender(sender: string): string {
  const clean = sender
    .toWellFormed()
    .replace(/\p{Cc}+/gu, " ")
    .trim();
  const cut = Array.from(clean).slice(0, POINTER_SENDER_MAX).join("").trim();
  return cut === "" ? "unknown" : cut;
}

/**
 * The one line a push types: it names the message and its sender, never the message text.
 * The sender is cleaned of control characters and cut, so the line is always typable and
 * under 400 characters, whatever the id and the sender are.
 */
export function pushPointer(id: number, sender: string, store: SessionLookup): string {
  return `devd: new message ${id} from ${cleanSender(senderRole(store, sender))}; run devd inbox`;
}

/**
 * The line of one wake that carries several messages: it names each id and each sender once.
 * With one message it is `pushPointer`'s line. It stays under 400 characters for any count.
 */
export function wakePointer(
  messages: readonly { id: number; from_addr: string }[],
  store: SessionLookup,
): string {
  const [first, ...rest] = messages;
  if (first === undefined) throw new Error("a wake pointer names at least one message");
  if (rest.length === 0) return pushPointer(first.id, first.from_addr, store);
  const ids = messages.slice(0, POINTER_IDS_MAX).map((m) => m.id);
  const more = messages.length - ids.length;
  const senders = [...new Set(messages.map((m) => cleanSender(senderRole(store, m.from_addr))))]
    .slice(0, POINTER_SENDERS_MAX)
    .join(", ");
  return `devd: new messages ${ids.join(", ")}${more > 0 ? ` and ${more} more` : ""} from ${senders}; run devd inbox`;
}
