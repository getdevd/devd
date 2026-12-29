import type { Result } from "../../src/core/result.ts";
import { err, ok } from "../../src/core/result.ts";
import type {
  Cursor,
  OutboxItem,
  OwnerReply,
  OwnerTransport,
} from "../../src/poll/owner-transport.ts";

/** A reply as the transport hands it over: `id` is its position, the cursor after it is `id + 1`. */
export function reply(id: number, over: Partial<OwnerReply> = {}): OwnerReply {
  return { id, cursor: id + 1, text: "yes, go", replyTo: 900, ...over };
}

/**
 * An owner transport the test scripts: `deliver` sets the replies it serves (those with an id
 * at or after the cursor, oldest first), each send is kept in `sent`, and a test may set
 * `settled`, `seen` and `failReceive`. `offsets` holds the cursor of each receive as a number.
 */
export class ScriptedOwnerTransport implements OwnerTransport {
  readonly sent: OutboxItem[] = [];
  readonly offsets: number[] = [];
  readonly timeouts: (number | undefined)[] = [];
  /** Each receive: the cursor as a number, and the long-poll timeout. */
  readonly calls: { offset: number; timeout: number | undefined }[] = [];
  settled?: NonNullable<OwnerTransport["settled"]>;
  seen?: NonNullable<OwnerTransport["seen"]>;
  /** Set: each receive fails with this text. */
  failReceive: string | null = null;
  /** The replies it serves; a test may push to it. */
  readonly queue: OwnerReply[] = [];

  deliver(...replies: OwnerReply[]): void {
    this.queue.splice(0, this.queue.length, ...replies);
  }

  async send(item: OutboxItem): Promise<Result<number | undefined, string>> {
    this.sent.push(item);
    return ok(undefined);
  }

  async receive(cursor: Cursor | null, options?: { timeoutS?: number }) {
    const from = typeof cursor === "number" ? cursor : 0;
    this.offsets.push(from);
    this.timeouts.push(options?.timeoutS);
    this.calls.push({ offset: from, timeout: options?.timeoutS });
    if (this.failReceive !== null) return err(this.failReceive);
    const replies = this.queue.filter((r) => r.id >= from).sort((a, b) => a.id - b.id);
    return ok({ replies, next: replies.at(-1)?.cursor ?? cursor });
  }
}
