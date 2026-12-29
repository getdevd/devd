import type { Store } from "../core/store.ts";
import { deliveryText } from "../messages/render.ts";

/**
 * The start text of a session at `name`, with the messages that waited for it. A message that
 * was due while no session ran is listed here, not dropped, and `ack` acks them once the session
 * has started: the start is the wake, so they are read at no extra model call.
 */
export function withWaitingMessages(
  store: Store,
  name: string,
  base: string,
): { readonly text: string; readonly ack: () => void } {
  const waiting = store.pendingMessages([name]);
  if (waiting.length === 0) return { text: base, ack: () => {} };
  return {
    text: `${base}\n\n${deliveryText(waiting, undefined, undefined, "at-wake")}`,
    ack: () => {
      store.ackMessages(
        waiting.map((m) => m.id),
        [name],
      );
    },
  };
}
