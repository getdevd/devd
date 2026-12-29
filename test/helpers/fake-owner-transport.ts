import { err, ok } from "../../src/core/result.ts";
import type {
  Cursor,
  OutboxItem,
  OwnerReply,
  OwnerTransport,
} from "../../src/poll/owner-transport.ts";

/**
 * An in-memory owner transport. It numbers each sent text, keeps the replies the owner posts,
 * serves them from a cursor, and can lose its connection: while down it fails each call, and
 * the reconnect starts a new epoch.
 */
export class FakeOwnerTransport implements OwnerTransport {
  readonly sent: { delivery: number; item: OutboxItem }[] = [];
  readonly cursors: (Cursor | null)[] = [];
  #replies: OwnerReply[] = [];
  #next = 100;
  #replyId = 1;
  #epoch = 1;
  #up = true;
  #rewind: number | null = null;

  /** The owner posts a reply; `replyTo` is the delivery id of the text it answers. */
  post(text: string, replyTo: number | null): OwnerReply {
    const id = this.#replyId++;
    const reply: OwnerReply = { id, cursor: id + 1, text, replyTo };
    this.#replies.push(reply);
    return reply;
  }

  /** The next read starts at this cursor, whatever devd stored: a redelivery after a reconnect. */
  rewindTo(cursor: number): void {
    this.#rewind = cursor;
  }

  disconnect(): void {
    this.#up = false;
  }

  /** The transport is back and lost the state of its old connection. */
  reconnect(): void {
    this.#up = true;
    this.#epoch++;
  }

  deliveryOf(text: string): number | undefined {
    return this.sent.find((s) => s.item.text === text)?.delivery;
  }

  async send(item: OutboxItem) {
    if (!this.#up) return err("transport is down");
    const delivery = this.#next++;
    this.sent.push({ delivery, item });
    return ok(delivery);
  }

  async receive(cursor: Cursor | null) {
    this.cursors.push(cursor);
    if (!this.#up) return err("transport is down");
    const from = this.#rewind ?? (typeof cursor === "number" ? cursor : 0);
    this.#rewind = null;
    const replies = this.#replies.filter((r) => r.id >= from);
    return ok({ replies, next: replies.at(-1)?.cursor ?? cursor, epoch: `epoch-${this.#epoch}` });
  }
}
