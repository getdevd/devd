import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "../core/clock.ts";
import { blockerReminderMinutes, type Config } from "../core/config.ts";
import { type OriginalPush, ownerPushesFold } from "../core/folds/owner-pushes.ts";
import { pushClassesFold } from "../core/folds/push-classes.ts";
import { acquireLock } from "../core/locks.ts";
import { inQuietHours } from "../core/quiet-hours.ts";
import type { MessageRow, Store } from "../core/store.ts";
import { forAudience } from "./owner-audience.ts";
import { ownerChannel } from "./owner-channel.ts";
import type { OwnerTransport } from "./owner-transport.ts";

const MAX_PER_POLL = 5;
const MAX_TEXT = 300;
const MAX_CHUNK = 4096;

export type OwnerPushDeps = {
  readonly store: Store;
  readonly clock: Clock;
  readonly config: Pick<Config, "owner_push" | "em" | "owner">;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly transport?: OwnerTransport | undefined;
  readonly fetch?: typeof fetch | undefined;
  readonly lockDir: string;
  readonly warn: (line: string) => void;
  /** Tests only: the text limit of the push rules, 400 when unset. */
  readonly maxText?: number;
};

const NO_REPLY = "NO_REPLY";

/** The push classes whose text is sent as it is, with no `ACTION:` prefix. */
const CLASSES: readonly unknown[] = ["BLOCKED", "RELEASE", "SUMMARY"];

const TAGS = ["ACTION:", "BLOCKED", "SHIPPED:", "MILESTONE:", "RELEASE", "SUMMARY"];

/** The push text of a non-EM message, or null when it is stored and not pushed. */
function pushText(m: MessageRow, cls: unknown): string | null {
  const tagged = TAGS.some((t) => m.text.startsWith(t)) || CLASSES.includes(cls);
  if (m.type === "message" && !tagged) return null;
  const text = tagged ? m.text : `ACTION: ${m.text}`;
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text;
}

/** Splits a text into pushes of at most 4096 characters, in order. */
function chunks(text: string): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > MAX_CHUNK) {
    const nl = rest.lastIndexOf("\n", MAX_CHUNK - 1);
    if (nl >= 1) {
      out.push(rest.slice(0, nl));
      rest = rest.slice(nl + 1);
    } else {
      out.push(rest.slice(0, MAX_CHUNK));
      rest = rest.slice(MAX_CHUNK);
    }
  }
  out.push(rest);
  return out;
}

/** The message ids that already have an `owner.push` event. */
function sentIds(store: Store): Set<number> {
  return new Set(store.fold(ownerPushesFold).pushed.map(([message]) => message));
}

/** Records a sent message, with its delivery id so a reply can be matched to it. */
function recordPush(
  store: Store,
  message: number,
  delivery: number | undefined,
  target: number | null,
): void {
  store.appendEvent("owner.push", {
    message,
    // legacy storage name, not the Telegram adapter: the delivery id of any transport
    ...(delivery === undefined ? {} : { telegram: delivery }),
    ...(target === null ? {} : { target }),
  });
}

// legacy storage name, not the Telegram adapter: `telegram` is the delivery id
export type Target = { message: number; telegram: number | undefined };

/**
 * The message an EM message answers: the newest owner text the EM had read (acked) before it
 * was written, or pushed ask before it, that no earlier EM push has answered. An answered or
 * acked ask is no target. An unread text is no target, so an unsolicited push does not take
 * it. Null when there is none. The target may hold no delivery id; it is still used up, and
 * the push then goes out unthreaded.
 */
export function targetOf(store: Store, m: MessageRow): Target | null {
  const found = [
    ...pushedAsks(store).filter(
      (t) => askIsLive(store, t.message) && sameCard(store, t.message, m),
    ),
    ...readTexts(store, m.created_at),
  ];
  const { claimed } = store.fold(ownerPushesFold);
  found.sort((a, b) => b.message - a.message);
  return found.find((t) => t.message < m.id && !claimed.has(t.message)) ?? null;
}

/** True when a pushed ask is neither answered nor acked, and a BLOCKED one is still open. */
function askIsLive(store: Store, id: number): boolean {
  const ask = store.getMessage(id);
  if (ask === null || ask.acked_at !== null || store.hasReply(id)) return false;
  return !ask.text.startsWith("BLOCKED") || blockerState(store, ask) === "open";
}

const CARD_ID = /\b[A-Z][A-Z0-9]*-\d+\b/;

/** True when an ask and a push name the same card, or neither names one, and share a tag: a follow-up, not an unrelated push. */
function sameCard(store: Store, ask: number, m: MessageRow): boolean {
  const text = store.getMessage(ask)?.text ?? "";
  const tag = (t: string) => /^[A-Z]+/.exec(t)?.[0];
  return CARD_ID.exec(text)?.[0] === CARD_ID.exec(m.text)?.[0] && tag(text) === tag(m.text);
}

/**
 * Whether a BLOCKED ask is still open. It is cleared when answered, or when the card named in
 * its text has no session in the blocked state. With no parseable card id it stays open until
 * answered.
 */
export function blockerState(store: Store, ask: MessageRow): "open" | "cleared" {
  if (store.hasReply(ask.id)) return "cleared";
  const card = CARD_ID.exec(ask.text)?.[0];
  if (card === undefined) return "open";
  const blocked = store
    .listSessions()
    .some((s) => s.card_id === card && s.status === "gone" && s.exit_reason === "blocked");
  return blocked ? "open" : "cleared";
}

/**
 * The message a tell names with `--reply-to`, with its delivery id when it is an owner text;
 * null when it names none. A reply to an ask is an answer, not a push, so it names no target.
 * A named target with no delivery id sends the push unthreaded: nothing is inferred.
 */
function namedTarget(store: Store, m: MessageRow): Target | null {
  if (m.reply_to === null || store.getMessage(m.reply_to)?.type === "ask") return null;
  const text = store.eventsOfKind("owner.text").find((e) => e.data.message === m.reply_to);
  // legacy storage name, not the Telegram adapter
  return { message: m.reply_to, telegram: idOrUndefined(text?.data.telegram_message_id) };
}

const idOrUndefined = (v: unknown) => (typeof v === "number" ? v : undefined);

/** The asks to the owner that were pushed, with the delivery id of the push. */
export function pushedAsks(store: Store): Target[] {
  const asks = new Set(store.asksTo("owner").map((x) => x.id));
  return (
    store
      .fold(ownerPushesFold)
      .pushed.filter(([message]) => asks.has(message))
      // legacy storage name, not the Telegram adapter
      .map(([message, telegram]) => ({ message, telegram }))
  );
}

/** The owner texts the EM had acked by `before`, with the delivery id of the text. */
function readTexts(store: Store, before: number): Target[] {
  return store.eventsOfKind("owner.text").flatMap((e) => {
    const message = e.data.message;
    if (typeof message !== "number") return [];
    const read = store.getMessage(message)?.acked_at ?? null;
    if (read === null || read > before) return [];
    // legacy storage name, not the Telegram adapter
    return [{ message, telegram: idOrUndefined(e.data.telegram_message_id) }];
  });
}

type Pending = { m: MessageRow; parts: string[]; buttons: boolean };

type Who = {
  em: ReadonlySet<string>;
  tl: ReadonlySet<string>;
  emRuns: boolean;
  /** The stored push class of each message id. */
  classes: ReadonlyMap<number, unknown>;
  /** The text as the configured audience reads it; runs on the whole text, before it is split. */
  plain: (text: string) => string;
};

/** The parts to push for a message, [] when it is held, or null for a blank or `NO_REPLY` EM message. */
function partsOf(m: MessageRow, who: Who): string[] | null {
  if (who.em.has(m.from_addr)) {
    if (m.text.trim() === "" || m.text.trim() === NO_REPLY) return null;
    return m.type === "message" || m.type === "ask" ? chunks(who.plain(m.text)) : [];
  }
  if (who.emRuns && (who.tl.has(m.from_addr) || m.from_addr.startsWith("tl:"))) return [];
  const text = pushText({ ...m, text: who.plain(m.text) }, who.classes.get(m.id));
  return text === null ? [] : [text];
}

/** Who the senders are and the stored class of each message. */
function whoOf(store: Store, config: Pick<Config, "owner">): Who {
  const sessions = store.listSessions();
  const idsOf = (role: string) =>
    new Set(sessions.flatMap((s) => (s.role === role ? [s.session_id, s.name] : [])));
  const classes = store.fold(pushClassesFold);
  return {
    em: idsOf("em"),
    tl: idsOf("tl"),
    emRuns: store.runningSessions().some((s) => s.role === "em"),
    classes,
    plain: (text) => forAudience(config, text),
  };
}

/** Whether quiet hours hold `m`: only an EM message with the stored class URGENT is let through. */
const heldInQuiet = (m: MessageRow, who: Who): boolean =>
  !(who.em.has(m.from_addr) && who.classes.get(m.id) === "URGENT");

/** The new messages to push, oldest first. Blank and `NO_REPLY` EM messages are acked and left out. */
function collect(
  store: Store,
  config: Pick<Config, "owner">,
  after: number,
  quiet: boolean,
  maxText?: number,
): Pending[] {
  const who = whoOf(store, config);
  const hold = quiet && who.emRuns;
  const sent = sentIds(store);
  const todo: Pending[] = [];
  for (const m of store.ownerMessagesAfter(after)) {
    if (sent.has(m.id) || (m.reply_to !== null && namedTarget(store, m) === null)) continue;
    const parts = partsOf(m, who);
    if (parts === null) store.ackMessages([m.id], ["owner"]);
    else if (parts.length > 0 && clearsRules(store, m, maxText) && !(hold && heldInQuiet(m, who)))
      todo.push({ m, parts, buttons: wantsButtons(store, m, who) });
  }
  return todo;
}

/** True when the push rules let `m` go; otherwise stores the refusal and acks it. */
function clearsRules(store: Store, m: MessageRow, maxText?: number): boolean {
  const reason = store.pushRefusalOf(m, maxText);
  if (reason !== null) store.refuseStoredPush(m, reason);
  return reason === null;
}

/** Whether an open EM ask gets answer buttons. */
const wantsButtons = (store: Store, m: MessageRow, who: Who): boolean =>
  who.em.has(m.from_addr) && m.type === "ask" && !store.hasReply(m.id);

/** One push: the delivery id on success (undefined when none came back), or the error text. */
async function pushOne(
  transport: OwnerTransport,
  text: string,
  buttons: boolean,
  ask: number,
  replyTo: number | undefined,
): Promise<{ ok: true; id: number | undefined } | { ok: false; error: string }> {
  try {
    const res = await transport.send({
      text,
      buttons,
      ...(buttons ? { ask } : {}),
      ...(replyTo === undefined ? {} : { replyTo }),
    });
    return res.ok ? { ok: true, id: res.value } : { ok: false, error: res.error };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Sends the parts in order; returns the id of the last one sent, or null when none went out. */
async function sendParts(
  deps: OwnerPushDeps,
  transport: OwnerTransport,
  id: number,
  parts: readonly string[],
  buttons: boolean,
  replyTo: number | undefined,
): Promise<{ id: number | undefined } | null> {
  let last: { id: number | undefined } | null = null;
  const lastIndex = parts.findLastIndex((p) => p.trim() !== "");
  for (const [i, part] of parts.entries()) {
    if (part.trim() === "") continue;
    const res = await pushOne(transport, part, buttons && i === lastIndex, id, replyTo);
    if (!res.ok) {
      const label = last === null ? `message ${id}` : `message ${id} chunk ${i + 1}`;
      deps.warn(`owner push: ${label} not sent: ${res.error}`);
      break;
    }
    last = { id: res.id };
  }
  return last;
}

/** Whether a message to the owner has a reply, by `reply_to` or as an ask with an answer. */
const hasAnswer = (store: Store, m: MessageRow): boolean =>
  store.hasReply(m.id) || store.answerTo(m.id) !== null;

/** The most open rows the backlog row names. */
const BACKLOG_OPEN = 10;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The backlog row's text: the unacked rows to the owner at or below `start`, how many of them
 * were never pushed, and the open asks and BLOCKED rows of the last day. Null when no
 * earlier row is unacked: then there is no backlog to tell.
 */
function backlogText(store: Store, start: number, now: number): string | null {
  const rows = store
    .ownerMessagesAfter(0)
    .filter((m) => m.id <= start && m.closed_at === null && !hasAnswer(store, m));
  const first = rows[0];
  const last = rows.at(-1);
  if (first === undefined || last === undefined) return null;
  const sent = sentIds(store);
  const never = rows.filter((m) => !sent.has(m.id)).length;
  const open = rows
    .filter(
      (m) =>
        m.created_at >= now - DAY_MS &&
        ((m.type === "ask" && !store.hasReply(m.id)) || /^BLOCKED\b/.test(m.text)),
    )
    .slice(-BACKLOG_OPEN)
    .map((m) => `${m.id}: ${(m.text.split("\n")[0] ?? "").slice(0, 160)}`);
  return [
    `backlog: ${rows.length} earlier messages to the owner are unacknowledged (ids ${first.id} to ${last.id}); ${never} of them were never pushed. Open from the last 24 hours:`,
    ...(open.length === 0 ? ["none"] : open),
    "The EM has the rest of them.",
  ].join("\n");
}

/**
 * With no owner transport, the EM reads the owner address: once, record the start point with
 * `via: "em"` and store one backlog row to the owner above it, when there is a backlog. Later
 * calls do nothing.
 */
function startEmOwnerReads(store: Store, clock: Clock): void {
  if (store.emReadsOwnerAfter() !== null) return;
  // The text is read before the write lock: a row added meanwhile is above `start` and
  // reaches the EM on its own.
  const start = store.maxMessageId();
  const text = backlogText(store, start, clock.now());
  store.atomicallyNow(() => {
    if (store.emReadsOwnerAfter() !== null) return;
    store.appendEvent("owner.push-start", { message: start, via: "em" });
    if (text !== null)
      store.addDevdMessage({
        kind: "owner-push-backlog",
        type: "message",
        from: "poll",
        to: "owner",
        text,
      });
  });
}

/**
 * Sends each new ask and tell to the owner, once each, oldest first, at most 5 per call.
 * A row is new when its id is above the start point, which the first usable call records.
 * One process at a time: another holder of the lock makes this call do nothing.
 * With no transport the EM reads the owner address instead; once it does, a transport is
 * ignored, so each row has one reader.
 */
export async function pushOwnerMessages(deps: OwnerPushDeps): Promise<void> {
  const { store } = deps;
  const channel = ownerChannel(deps);
  if (channel.state === "off") {
    startEmOwnerReads(store, deps.clock);
    return;
  }
  if (store.emReadsOwnerAfter() !== null) {
    deps.warn("owner push: the EM reads owner; transport ignored");
    return;
  }
  const { transport } = channel;
  mkdirSync(deps.lockDir, { recursive: true });
  const lock = await acquireLock(
    join(deps.lockDir, "owner-push.lock"),
    { timeoutMs: 0 },
    { clock: deps.clock, label: "owner-push" },
  );
  if (!lock.ok) return;
  try {
    let start = store.newestEventOfKind("owner.push-start");
    if (start === null) {
      store.appendEvent("owner.push-start", { message: store.maxMessageId() });
      start = store.newestEventOfKind("owner.push-start");
    }
    const after = typeof start?.data.message === "number" ? start.data.message : 0;
    const em = new Set(
      store.listSessions().flatMap((s) => (s.role === "em" ? [s.session_id, s.name] : [])),
    );
    const quiet = inQuietHours(deps.config, deps.clock.now());
    for (const { m, parts, buttons } of collect(
      store,
      deps.config,
      after,
      quiet,
      deps.maxText,
    ).slice(0, MAX_PER_POLL)) {
      const target = namedTarget(store, m) ?? (em.has(m.from_addr) ? targetOf(store, m) : null);
      // legacy storage name, not the Telegram adapter
      const last = await sendParts(deps, transport, m.id, parts, buttons, target?.telegram);
      if (last !== null) recordPush(store, m.id, last.id, target?.message ?? null);
    }
    await resendAfterReconnect(deps, transport, quiet);
    await pushNotes(deps, transport, quiet);
  } finally {
    lock.value.release();
  }
}

/** The cleared notes and reminders; none go out in quiet hours while an EM runs. */
async function pushNotes(
  deps: OwnerPushDeps,
  transport: OwnerTransport,
  quiet: boolean,
): Promise<void> {
  if (quiet && deps.store.runningSessions().some((s) => s.role === "em")) return;
  await pushCleared(deps, transport);
  await pushReminders(deps, transport);
}

/** The pushed BLOCKED asks whose blocker cleared and that have no cleared note yet. */
function unnotedCleared(store: Store): { ask: MessageRow; delivery: number | undefined }[] {
  const done = new Set(store.eventsOfKind("owner.cleared").map((e) => e.data.message));
  return pushedAsks(store).flatMap((t) => {
    const ask = store.getMessage(t.message);
    if (!ask?.text.startsWith("BLOCKED") || done.has(ask.id)) return [];
    const due = blockerState(store, ask) === "cleared";
    // legacy storage name, not the Telegram adapter
    return due ? [{ ask, delivery: t.telegram }] : [];
  });
}

/** Pushes one "cleared" note, once, under the push of each BLOCKED ask whose blocker cleared. */
async function pushCleared(deps: OwnerPushDeps, transport: OwnerTransport): Promise<void> {
  for (const { ask, delivery } of unnotedCleared(deps.store).slice(0, MAX_PER_POLL)) {
    const line = forAudience(deps.config, `cleared: ${ask.text.split("\n")[0] ?? ""}`);
    const text = line.length > MAX_TEXT ? `${line.slice(0, MAX_TEXT - 1)}…` : line;
    const res = await pushOne(transport, text, false, ask.id, delivery);
    if (res.ok) deps.store.appendEvent("owner.cleared", { message: ask.id });
    else deps.warn(`owner push: cleared note for message ${ask.id} not sent: ${res.error}`);
  }
}

/** The age of a blocker as "45m", "2h" or "1h 30m". */
function ageText(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const rest = minutes % 60;
  return rest === 0 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 60)}h ${rest}m`;
}

type Original = OriginalPush;

/** The original push of each message and the time of the newest reminder of each ask. */
function pushHistory(store: Store): { first: Map<number, Original>; last: Map<number, number> } {
  const { first, lastReminder } = store.fold(ownerPushesFold);
  return { first, last: lastReminder };
}

/** The open BLOCKED asks whose next reminder is due, with their original push. */
function dueReminders(deps: OwnerPushDeps): { ask: MessageRow; original: Original }[] {
  const { store } = deps;
  const every = blockerReminderMinutes(deps.config) * 60_000;
  const now = deps.clock.now();
  const { first, last } = pushHistory(store);
  const due: { ask: MessageRow; original: Original }[] = [];
  for (const [id, original] of first) {
    const ask = store.getMessage(id);
    if (ask?.type !== "ask" || ask.to_addr !== "owner" || !ask.text.startsWith("BLOCKED")) continue;
    if (now - (last.get(id) ?? original.at) < every) continue;
    if (blockerState(store, ask) === "open") due.push({ ask, original });
  }
  return due;
}

/**
 * Pushes "still blocked, <age>: <first line>" under the original push of each open BLOCKED
 * ask, once per interval after its last push or reminder. A reminder is an `owner.push` event
 * with a `reminder` key, so the due time survives a restart. The age counts from the original push.
 */
async function pushReminders(deps: OwnerPushDeps, transport: OwnerTransport): Promise<void> {
  for (const { ask, original } of dueReminders(deps).slice(0, MAX_PER_POLL)) {
    const line = forAudience(
      deps.config,
      `still blocked, ${ageText(deps.clock.now() - original.at)}: ${ask.text.split("\n")[0] ?? ""}`,
    );
    if (blockerState(deps.store, ask) !== "open") continue;
    const text = line.length > MAX_CHUNK ? `${line.slice(0, MAX_CHUNK - 1)}…` : line;
    // legacy storage name, not the Telegram adapter
    const res = await pushOne(transport, text, false, ask.id, original.telegram);
    if (res.ok) {
      deps.store.appendEvent("owner.push", {
        reminder: ask.id,
        // legacy storage name, not the Telegram adapter
        ...(res.id === undefined ? {} : { telegram: res.id }),
      });
    } else deps.warn(`owner push: reminder for message ${ask.id} not sent: ${res.error}`);
  }
}

/**
 * After a reconnect (the reply stage stored a new transport epoch), sends each ask that was
 * pushed before it and is still open once more. An ask is sent again once, ever: a `reminder`
 * row with a `resend` key marks it, so a later reconnect sends nothing for it. An answered ask
 * is not sent, and an ask first sent after the reconnect is not sent a second time.
 */
async function resendAfterReconnect(
  deps: OwnerPushDeps,
  transport: OwnerTransport,
  quiet: boolean,
): Promise<void> {
  const { store } = deps;
  const epoch = store.newestEventOfKind("owner.epoch");
  const epochId = epoch?.data.epoch;
  if (epoch?.data.reconnect !== true || typeof epochId !== "string") return;
  if (quiet && store.runningSessions().some((s) => s.role === "em")) return;
  const pushes = store.eventsOfKind("owner.push");
  const sentAgain = new Set(
    pushes.filter((e) => e.data.resend !== undefined).map((e) => e.data.reminder),
  );
  const before = new Set(pushes.filter((e) => e.id < epoch.id).map((e) => e.data.message));
  const who = whoOf(store, deps.config);
  for (const t of pushedAsks(store)) {
    const ask = store.getMessage(t.message);
    if (ask === null || sentAgain.has(ask.id) || !before.has(ask.id) || !askIsLive(store, ask.id))
      continue;
    const parts = partsOf(ask, who) ?? [];
    const last = await sendParts(
      deps,
      transport,
      ask.id,
      parts,
      wantsButtons(store, ask, who),
      undefined,
    );
    if (last !== null)
      store.appendEvent("owner.push", {
        reminder: ask.id,
        resend: epochId,
        // legacy storage name, not the Telegram adapter
        ...(last.id === undefined ? {} : { telegram: last.id }),
      });
  }
}

/** The time between the starts of two owner push passes of the listener. */
const LISTEN_PUSH_EVERY_MS = 5000;

/**
 * Runs the owner push stage, one pass start every 5 s (a slow pass shortens the wait), until `end` is called, so a message to the owner goes
 * out within seconds with no poll pass. A failed pass is a warning; the next pass tries again.
 * The poll pass takes the same lock, so a message goes out once.
 */
export function startOwnerPushLoop(deps: OwnerPushDeps): { end: () => Promise<void> } {
  let stopped = false;
  let cancel: () => void = () => {};
  let wake: () => void = () => {};
  const loop = (async () => {
    while (!stopped) {
      const began = deps.clock.now();
      try {
        await pushOwnerMessages(deps);
      } catch (e) {
        deps.warn(`owner push: ${e instanceof Error ? e.message : String(e)}`);
      }
      // A clock whose timers fire at once must not starve the long poll beside this loop.
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (stopped) break;
      await new Promise<void>((resolve) => {
        wake = resolve;
        cancel = deps.clock.timer(
          Math.max(0, LISTEN_PUSH_EVERY_MS - (deps.clock.now() - began)),
          resolve,
        );
      });
    }
  })();
  return {
    end: async () => {
      stopped = true;
      cancel();
      wake();
      await loop;
    },
  };
}
