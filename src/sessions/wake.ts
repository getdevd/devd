import type { Clock } from "../core/clock.ts";
import type { MessageRow, SessionRow, Store } from "../core/store.ts";
import { openCosStuck } from "../tick/cos-stuck.ts";
import { ownedBy } from "./target.ts";

const HOUR_MS = 60 * 60 * 1000;

/**
 * How long a live TL, EM or Engineer must be quiet, and its oldest pending message must be
 * old, before `devd poll` wakes it though the Stop hook never set `idle_since`. A session
 * with a tool running is never woken this way, so an Engineer in a long tool call is safe.
 */
export const WAKE_AFTER_S = 300;

/**
 * When the process list cannot be read, a session counts as running a tool until its pane
 * has been quiet this long, and as waiting after that.
 */
export const TOOL_UNREADABLE_QUIET_S = 900;

/** A woken session that has not acked a message this long after the first wake with it is reported. */
const UNREAD_AFTER_WAKE_MS = 600 * 1000;

/** Least time between two wakes of one session. */
export const WAKE_COOLDOWN_MS = 900 * 1000;

/** Most wakes of one session in any rolling hour; it is woken no more until it acks a message. */
const MAX_WAKES_PER_HOUR = 3;

/** Who is told about a session that does not read its messages: the EM for a TL when one runs, else the owner. An Engineer's TL is told instead (see `tellUnreadAfterWake`). */
export function parentOf(row: SessionRow, store: Store): "em" | "owner" {
  return row.role === "tl" && store.runningSessions().some((r) => r.role === "em") ? "em" : "owner";
}

/**
 * Whether `m` is an ask to the role address of a TL or EM that an automatic reply settled
 * (see `Store.hasAutoReply`). Such an ask stays unacked, but it neither wakes the session nor
 * counts as unread. A message to a session id, a plain message and an Engineer's ask are
 * never settled, since only asks to `tl:<p>` and `em` are auto-answered.
 */
export function isSettled(row: SessionRow, m: MessageRow, store: Store): boolean {
  if (row.role !== "tl" && row.role !== "em" && row.role !== "operator") return false;
  return m.to_addr === row.name && m.to_addr !== row.session_id && store.hasAutoReply(m.id);
}

/** Most pointers one pending message gets from devd; after that it stays pending and its parent is told once. */
export const MAX_POINTERS_PER_MESSAGE = 3;

/** How many pointers named message `id`: a pointer counts only for the one message it names. */
export function pointerAttempts(id: number, pointers: readonly { message: number }[]): number {
  return pointers.filter((p) => p.message === id).length;
}

/**
 * Whether another pointer may be pushed for `row` now. Only pointers for messages still pending
 * (`pendingIds`) count: the newest of them is at least `WAKE_AFTER_S` old, and fewer than
 * `MAX_WAKES_PER_HOUR` of them were pushed in the last hour. A pointer for an acked message
 * holds nothing: the session read it. With no pending pointer it is true.
 */
export function pointerAllowed(
  pointers: readonly { at: number; message: number }[],
  pendingIds: ReadonlySet<number>,
  clock: Clock,
): boolean {
  const now = clock.now();
  const unread = pointers.filter((p) => pendingIds.has(p.message));
  const last = unread[unread.length - 1];
  if (last === undefined) return true;
  if (now - last.at < WAKE_AFTER_S * 1000) return false;
  return unread.filter((p) => p.at > now - HOUR_MS).length < MAX_WAKES_PER_HOUR;
}

const addressesOf = (row: SessionRow): string[] => ownedBy(row);

/**
 * Whether `devd poll` may wake `row` now. A session at the hourly cap is not woken; the
 * first refusal at the cap tells the parent once and marks the session. The mark holds
 * until an ack of any of its messages lifts it. The wake log stays, so after an ack the
 * hourly limit and the cooldown still apply, and a full hour refuses without a new tell.
 * The caller has checked everything else that a wake needs.
 */
export function wakeAllowed(row: SessionRow, store: Store, clock: Clock): boolean {
  const now = clock.now();
  const hourFull = store.wakesAfter(row.session_id, now - HOUR_MS) >= MAX_WAKES_PER_HOUR;
  const cappedAt = store.wakeCappedAt(row.session_id);
  if (cappedAt !== null) {
    if (!store.hasAckSince(addressesOf(row), cappedAt)) return false;
    if (hourFull) return false;
    store.liftWakeCap(row.session_id);
  } else if (hourFull) {
    const why = `session ${row.name} was woken ${MAX_WAKES_PER_HOUR} times in an hour and still has unread messages; devd wakes it no more until it acks a message. Check it with devd sessions; resume it with devd resume ${row.name} or end it with devd stop ${row.name}.`;
    store.atomicallyNow(() => {
      store.recordWakeCap(row.session_id, parentOf(row, store), why);
      if (row.role === "em" && store.isChiefAlone())
        openCosStuck(
          store,
          row,
          "wake-cap",
          `devd woke it ${MAX_WAKES_PER_HOUR} times in an hour and it did not read its messages`,
        );
    });
    return false;
  }
  const last = store.lastWakeAt(row.session_id);
  return last === null || now - last >= WAKE_COOLDOWN_MS;
}

/**
 * Tells the parent once about the messages that are still unacked `UNREAD_AFTER_WAKE_MS`
 * after the first wake that delivered them: one tell for each session, naming each message
 * with its age. A message is named once. The time never moves: a later wake with the same
 * message does not restart it. Returns how many tells it stored.
 */
export function tellUnreadAfterWake(store: Store, clock: Clock): number {
  const now = clock.now();
  const minutes = (ms: number) => Math.floor(ms / 60_000);
  const bySession = new Map<string, ReturnType<Store["unreadAfterWake"]>>();
  for (const u of store.unreadAfterWake(now - UNREAD_AFTER_WAKE_MS))
    bySession.set(u.session_id, [...(bySession.get(u.session_id) ?? []), u]);
  let told = 0;
  for (const [sessionId, all] of bySession) {
    const row = store.getSession(sessionId);
    if (row === null) continue;
    const unread = all.filter((u) => !isSettled(row, u.message, store));
    if (unread.length === 0) continue;
    const named = unread
      .map(
        (u) =>
          `message ${u.message.id} (from ${u.message.from_addr}, ${minutes(now - u.message.created_at)} minutes old)`,
      )
      .join(", ");
    const text = `session ${row.name} has not read ${named}. devd woke it with ${unread.length === 1 ? "it" : "them"} at least ${minutes(UNREAD_AFTER_WAKE_MS)} minutes ago. Check it with devd sessions; resume it with devd resume ${row.name} or end it with devd stop ${row.name}.`;
    const ids = unread.map((u) => u.message.id);
    // The TL owns the Engineer slots, so it gets this tell and the owner gets no copy.
    const to =
      row.role === "engineer" && row.project !== null ? `tl:${row.project}` : parentOf(row, store);
    if (store.recordUnreadTell(ids, to, text)) told += 1;
  }
  return told;
}
