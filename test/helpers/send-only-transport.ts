import type { Result } from "../../src/core/result.ts";
import { ok } from "../../src/core/result.ts";
import type { OutboxItem, OwnerReply, OwnerTransport } from "../../src/poll/owner-transport.ts";

/** An owner transport that only sends: `send` is the given call and `receive` finds no reply. */
export function sendOnly(
  send: (item: OutboxItem) => Promise<Result<number | undefined, string>>,
): OwnerTransport {
  return { send, receive: async (cursor) => ok({ replies: [], next: cursor }) };
}

/** An owner transport that only receives: it serves the replies with an id at or after the cursor. */
export function receiveOnly(replies: readonly OwnerReply[]): OwnerTransport {
  return {
    send: async () => ok(undefined),
    async receive(cursor) {
      const from = typeof cursor === "number" ? cursor : 0;
      const got = replies.filter((r) => r.id >= from).sort((a, b) => a.id - b.id);
      return ok({ replies: got, next: got.at(-1)?.cursor ?? cursor });
    },
  };
}
