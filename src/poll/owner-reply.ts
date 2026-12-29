import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "../core/clock.ts";
import type { Config } from "../core/config.ts";
import { ownerPushesFold } from "../core/folds/owner-pushes.ts";
import { acquireLock } from "../core/locks.ts";
import { answerFromOwnerText } from "../core/owner-answer.ts";
import type { Result } from "../core/result.ts";
import type { MessageRow, Store } from "../core/store.ts";
import { ownerChannel } from "./owner-channel.ts";
import type { OwnerReply, OwnerTransport, ReplyOutcome } from "./owner-transport.ts";

const OFFSET_EVENT = "owner.reply-offset";
const TEXT_EVENT = "owner.text";

export type OwnerReplyDeps = {
  readonly store: Store;
  readonly clock: Clock;
  readonly config: Pick<Config, "owner_push">;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly transport?: OwnerTransport | undefined;
  readonly fetch?: typeof fetch | undefined;
  /** Runs `recoverFor` for the address of a stored answer or message, after the commit. */
  readonly recoverEm?: ((to: string) => Promise<void>) | undefined;
  /** The earlier name of `recoverEm`; used when `recoverEm` is unset. */
  readonly wake?: ((to: string) => Promise<void>) | undefined;
  readonly lockDir: string;
  readonly warn: (line: string) => void;
  /** Gets the `listener.press` lines; stderr when unset. */
  readonly log?: ((line: string) => void) | undefined;
};

/** The asks to the owner that the owner has not written back to, oldest first. */
export function openAsks(store: Store): MessageRow[] {
  return store.asksTo("owner").filter((m) => !store.hasReply(m.id));
}

/** The ask a delivery id was sent for, or null. */
function askOfDelivery(store: Store, delivery: number): number | null {
  // legacy storage name, not the Telegram adapter
  return store.fold(ownerPushesFold).askOfTelegram.get(delivery) ?? null;
}

/**
 * Stores a press of the Yes or No button of an ask as the answer to it. A press from another
 * channel or on an unknown ask stores nothing and is "unknown"; one on an answered ask is "answered".
 */
function handlePress(
  store: Store,
  u: OwnerReply,
): { outcome: ReplyOutcome; stored: Stored | null } {
  const none = (outcome: ReplyOutcome) => ({ outcome, stored: null });
  if (u.press === undefined || u.foreign === true) return none("unknown");
  const res = store.answerOwnerAsk(u.press.ask, u.press.answer, u.id);
  if (res === "repeat" || res === "closed") return none("answered");
  if (res === "not-an-owner-ask") {
    const row = store.getMessage(u.press.ask);
    const answered = row?.type === "ask" && row.to_addr === "owner" && store.hasReply(row.id);
    return none(answered ? "answered" : "unknown");
  }
  const to = store.getMessage(u.press.ask)?.from_addr;
  return to == null ? none("unknown") : { outcome: "stored", stored: { to } };
}

/** What a committed reply asks for: the address to wake, and whether to show it was read. */
type Stored = { readonly to: string; readonly seen?: boolean };

const CARD_IDS = /\b[A-Z][A-Z0-9]*-\d+\b/g;

/**
 * Meets the unmet need of each held card that the owner's text names, or of the card of the
 * BLOCKED message it replies to, by the rule of `answerFromOwnerText`. A card with two
 * or more unmet needs is left as it is and the owner gets the list of need ids in chat.
 */
function meetNeedsFromChat(store: Store, text: string, u: OwnerReply): void {
  const target = u.replyTo === null ? null : askOfDelivery(store, u.replyTo);
  const blocked = target === null ? null : store.getMessage(target);
  // The first card id of a BLOCKED message is its subject; later ones are only mentions.
  const subject = blocked?.text.startsWith("BLOCKED") ? blocked.text.match(CARD_IDS)?.[0] : null;
  answerFromOwnerText(store, text, { subject });
}

/**
 * Stores what a reply says: the answer to its ask, or a plain message to the EM. Gives
 * the address to wake, or null when nothing new was stored. A reply that names no known
 * delivery is a plain message, never an answer.
 */
function handle(store: Store, u: OwnerReply): Stored | null {
  const text = u.text?.trim() ?? "";
  if (u.foreign === true || text === "") return null;
  meetNeedsFromChat(store, text, u);
  const id = u.replyTo === null ? null : askOfDelivery(store, u.replyTo);
  const row = id === null ? null : store.getMessage(id);
  if (id !== null && row?.type === "ask" && row.to_addr === "owner") {
    const res = store.answerOwnerAsk(id, text, u.id);
    if (res === "repeat") return null;
    if (typeof res === "number") return row?.from_addr == null ? null : { to: row.from_addr };
  }
  return storePlain(store, text, u);
}

/** Stores a plain text as a message to the EM with its owner.text event, once per reply. */
function storePlain(store: Store, text: string, u: OwnerReply): Stored | null {
  if (store.eventsOfKind(TEXT_EVENT).some((e) => e.data.update === u.id)) return null;
  const external_id = u.id;
  const message = store.addMessage({
    kind: "owner-line",
    type: "message",
    from: "owner",
    to: "em",
    text,
    external_id,
  });
  store.appendEvent(TEXT_EVENT, {
    update: u.id,
    message,
    // legacy storage names, not the Telegram adapter: the delivery id and channel of any transport
    telegram_message_id: u.messageId ?? null,
    channel: "telegram",
  });
  return { to: "em", ...(u.messageId === undefined ? {} : { seen: true }) };
}

/**
 * Handles one reply in its own short transaction: the answer or message and the cursor
 * commit together or not at all. Gives the address to wake, or null.
 */
function commitReply(
  deps: OwnerReplyDeps,
  u: OwnerReply,
): { woken: Stored | null; outcome: ReplyOutcome | null; storedAt: number } {
  return deps.store.atomicallyNow(() => {
    let outcome: ReplyOutcome | null = null;
    let woken: Stored | null;
    if (u.press !== undefined) {
      const p = handlePress(deps.store, u);
      outcome = p.outcome;
      woken = p.stored;
    } else woken = handle(deps.store, u);
    deps.store.appendEvent(OFFSET_EVENT, { offset: u.cursor });
    return { woken, outcome, storedAt: deps.clock.now() };
  });
}

/** Runs one transport call after the commit; a failure is only a warning, the answer stays. */
async function attempt(
  deps: OwnerReplyDeps,
  what: string,
  call: () => Promise<Result<void, string>> | undefined,
): Promise<void> {
  try {
    const res = await call();
    if (res !== undefined && !res.ok) deps.warn(`owner reply: ${what}: ${res.error}`);
  } catch (e) {
    deps.warn(`owner reply: ${what}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** Wakes the session after the commit; a failure is only a warning, the answer stays. */
async function wake(deps: OwnerReplyDeps, to: string): Promise<void> {
  try {
    await (deps.recoverEm ?? deps.wake)?.(to);
  } catch (e) {
    deps.warn(`owner reply: wake ${to}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** The transport's note of a press and the `listener.press` line. */
async function afterPress(
  deps: OwnerReplyDeps,
  transport: OwnerTransport,
  u: OwnerReply,
  outcome: ReplyOutcome,
  received: number,
  storedAt: number,
): Promise<void> {
  // legacy storage name, not the Telegram adapter
  const delivery = u.press && deps.store.fold(ownerPushesFold).telegramOfAsk.get(u.press.ask);
  try {
    await transport.settled?.(u, outcome, {
      delivery,
      warn: (what, error) => deps.warn(`owner reply: ${what}: ${error}`),
    });
  } catch (e) {
    deps.warn(`owner reply: press: ${e instanceof Error ? e.message : String(e)}`);
  }
  const iso = (ms: number) => new Date(ms).toISOString();
  (deps.log ?? ((l) => process.stderr.write(`${l}\n`)))(
    `listener.press update=${u.id} outcome=${outcome} received=${iso(received)} ` +
      `stored=${outcome === "stored" ? iso(storedAt) : "none"} toast=${iso(deps.clock.now())}`,
  );
}

/** Handles one reply; false when the store failed and the batch must stop. */
async function handleReply(
  deps: OwnerReplyDeps,
  transport: OwnerTransport,
  u: OwnerReply,
): Promise<boolean> {
  const received = deps.clock.now();
  let woken: Stored | null;
  let outcome: ReplyOutcome | null;
  let storedAt: number;
  try {
    if (u.skipped === true)
      deps.warn(`owner reply: update ${u.id} skipped: not a message or a valid press`);
    ({ woken, outcome, storedAt } = commitReply(deps, u));
  } catch (e) {
    deps.warn(
      `owner reply: update ${u.id} not stored: ${e instanceof Error ? e.message : String(e)}`,
    );
    return false;
  }
  // Every transport call and the wake run after the commit.
  if (u.press !== undefined && outcome !== null)
    await afterPress(deps, transport, u, outcome, received, storedAt);
  if (woken === null) return true;
  const { seen } = transport;
  if (woken.seen !== undefined && seen !== undefined)
    await attempt(deps, "reaction", () => seen.call(transport, u));
  await wake(deps, woken.to);
  return true;
}

/** Notes the epoch of the transport: a changed one is a reconnect, which the push stage answers. */
function noteEpoch(store: Store, epoch: string | undefined): void {
  if (epoch === undefined) return;
  const last = store.newestEventOfKind("owner.epoch")?.data.epoch;
  if (last !== epoch) store.appendEvent("owner.epoch", { epoch, reconnect: last !== undefined });
}

/** Reads one batch from the stored cursor and handles it; false when the read or the store failed. */
async function readBatch(
  deps: OwnerReplyDeps,
  transport: OwnerTransport,
  timeoutS?: number,
): Promise<boolean> {
  const { store } = deps;
  const stored = store.newestEventOfKind(OFFSET_EVENT)?.data.offset;
  const cursor = typeof stored === "number" || typeof stored === "string" ? stored : null;
  const got = await transport.receive(cursor, timeoutS === undefined ? {} : { timeoutS });
  if (!got.ok) {
    deps.warn(`owner reply: ${got.error}`);
    return false;
  }
  noteEpoch(store, got.value.epoch);
  for (const u of got.value.replies) if (!(await handleReply(deps, transport, u))) return false;
  const { next } = got.value;
  const now = store.newestEventOfKind(OFFSET_EVENT)?.data.offset;
  if (next !== null && next !== (now ?? cursor)) store.appendEvent(OFFSET_EVENT, { offset: next });
  return true;
}

const LOCK_NAME = "owner-reply.lock";

function takeLock(deps: OwnerReplyDeps) {
  mkdirSync(deps.lockDir, { recursive: true });
  return acquireLock(
    join(deps.lockDir, LOCK_NAME),
    { timeoutMs: 0 },
    { clock: deps.clock, label: "owner-reply" },
  );
}

/**
 * Reads the owner's replies from the transport, from a stored cursor.
 * A text that replies to the message of a pushed, open ask is stored as the owner's answer
 * to it. Any other text is stored as a message to the EM. Replies from another chat are
 * dropped. The cursor moves past each reply once it is handled, in the same transaction.
 * An ask takes one answer and a plain text is stored once per update, so a repeated
 * delivery stores nothing twice. While the listener holds the lock, this stage is skipped.
 */
export async function readOwnerReplies(deps: OwnerReplyDeps): Promise<void> {
  const channel = ownerChannel(deps);
  // While the EM reads the owner address, the owner answers in the EM session, not here.
  if (channel.state !== "ok" || deps.store.emReadsOwnerAfter() !== null) return;
  const lock = await takeLock(deps);
  if (!lock.ok) {
    deps.warn("owner reply: skipped, another process holds owner-reply.lock");
    return;
  }
  try {
    await readBatch(deps, channel.transport);
  } finally {
    lock.value.release();
  }
}

/** The long poll of one `getUpdates` call, in seconds. */
export const LISTEN_TIMEOUT_S = 25;
const BACKOFF_START_MS = 1000;
const BACKOFF_MAX_MS = 30_000;

/**
 * The listener: takes `owner-reply.lock` for as long as it runs and loops a long
 * `getUpdates` call, handling each update as the poll stage does, and wakes the session
 * of each stored answer. A failed call waits 1 s, doubling to at most 30 s. Gives
 * "held" at once when another process holds the lock, else "stopped" when `stopped` turns true.
 */
export async function listenOwnerReplies(
  deps: OwnerReplyDeps,
  stopped: () => boolean = () => false,
): Promise<"held" | "stopped"> {
  const lock = await takeLock(deps);
  if (!lock.ok) return "held";
  const sleep = (ms: number) => new Promise<void>((r) => deps.clock.timer(ms, r));
  let backoff = 0;
  try {
    while (!stopped()) {
      const channel = ownerChannel(deps);
      if (channel.state !== "ok" || deps.store.emReadsOwnerAfter() !== null) return "stopped";
      let good = false;
      try {
        good = await readBatch(deps, channel.transport, LISTEN_TIMEOUT_S);
      } catch (e) {
        deps.warn(`owner reply: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (good) {
        backoff = 0;
        continue;
      }
      backoff = backoff === 0 ? BACKOFF_START_MS : Math.min(backoff * 2, BACKOFF_MAX_MS);
      await sleep(backoff);
    }
    return "stopped";
  } finally {
    lock.value.release();
  }
}
