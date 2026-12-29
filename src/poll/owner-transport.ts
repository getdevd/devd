import type { Result } from "../core/result.ts";

/** A place in a transport's stream of replies. Only the transport reads it; devd stores and returns it. */
export type Cursor = number | string;

/** One text for the owner. */
export type OutboxItem = {
  readonly text: string;
  /** Yes and No answer buttons for `ask`. */
  readonly buttons: boolean;
  /** The open ask the text is for. */
  readonly ask?: number;
  /** The delivery id of the earlier text this one answers, so it goes out as a thread. */
  readonly replyTo?: number;
};

/** One thing the owner sent back. */
export type OwnerReply = {
  /** Unique in its transport, the same on each delivery; the key that dedups a redelivery. */
  readonly id: number;
  /** The cursor that follows this reply: stored in the transaction that stores the reply. */
  readonly cursor: Cursor;
  readonly text: string | null;
  /** The delivery id of the text the owner answered, or null. */
  readonly replyTo: number | null;
  /** The delivery id of this reply itself. */
  readonly messageId?: number;
  /** A press on the Yes or No button of an ask. */
  readonly press?: { readonly ask: number; readonly answer: "Yes" | "No" };
  /** Not from the owner's channel: consumed, stored nowhere. */
  readonly foreign?: boolean;
  /** Neither a text nor a press: consumed with a warning. */
  readonly skipped?: boolean;
};

/** What the owner's press or text became in the store. */
export type ReplyOutcome = "stored" | "answered" | "unknown";

type ReceiveOptions = { readonly timeoutS?: number };

/**
 * How owner text leaves and owner replies arrive. devd calls
 * only these methods: it never reads a cursor or a delivery id.
 */
export type OwnerTransport = {
  /** Sends one text; gives its delivery id, or none when the transport has no ids. */
  send(item: OutboxItem): Promise<Result<number | undefined, string>>;
  /**
   * The replies after `cursor` (null: from the start) and the cursor after them. `epoch`
   * names the connection: a new epoch means the transport lost its state, so pending asks
   * are sent again.
   */
  receive(
    cursor: Cursor | null,
    options?: ReceiveOptions,
  ): Promise<
    Result<{ replies: OwnerReply[]; next: Cursor | null; epoch?: string | undefined }, string>
  >;
  /** After the commit of a press: tells the owner what became of it. Each failure goes to `warn`. */
  settled?(
    reply: OwnerReply,
    outcome: ReplyOutcome,
    context: { delivery: number | undefined; warn: (what: string, error: string) => void },
  ): Promise<void>;
  /** After the commit of a plain text: shows the owner it was read. */
  seen?(reply: OwnerReply): Promise<Result<void, string>>;
};
