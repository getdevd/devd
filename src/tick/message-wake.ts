import { type Config, hookBatchMinutes } from "../core/config.ts";
import type { MessageRow, SessionRow, Urgency } from "../core/store.ts";

/** The wake rule of a message: when its urgency lets it wake the recipient. The one place that decides. */

/** The default `messages.wake`: only a `high` message wakes at once. */
const DEFAULT_WAKE: Readonly<Record<Urgency, "now" | "later">> = {
  high: "now",
  med: "later",
  low: "later",
};

/** The default minutes a `later` message waits for a wake before it wakes by itself. */
const DEFAULT_LATER_AFTER_MIN = 30;

const MINUTE_MS = 60_000;

/** How long after its creation a message of this urgency is due: 0 for `now`, else the later delay. */
function wakeDelayMs(config: Partial<Config>, urgency: Urgency = "high"): number {
  const when = config.messages?.wake?.[urgency] ?? DEFAULT_WAKE[urgency];
  return when === "now"
    ? 0
    : (config.messages?.later_after_min ?? DEFAULT_LATER_AFTER_MIN) * MINUTE_MS;
}

/** The time a message is due: its created time plus the delay of its urgency. */
function dueAt(m: Pick<MessageRow, "created_at" | "urgency">, config: Partial<Config>): number {
  return m.created_at + wakeDelayMs(config, m.urgency);
}

/** Whether the message wakes its recipient at `now`: its due time came. */
function messageIsDue(
  m: Pick<MessageRow, "created_at" | "urgency">,
  config: Partial<Config>,
  now: number,
): boolean {
  return now >= dueAt(m, config);
}

/** The pending messages that are due at `now`. Only these wake a session. */
export function dueMessages<T extends Pick<MessageRow, "created_at" | "urgency">>(
  pending: readonly T[],
  config: Partial<Config>,
  now: number,
): T[] {
  return pending.filter((m) => messageIsDue(m, config, now));
}

/**
 * Whether the message wakes a recipient that has no running session. Only a `now` message starts
 * one; a `later` message waits for the session to start and is listed in its start text.
 */
export function startsSession(m: Pick<MessageRow, "urgency">, config: Partial<Config>): boolean {
  return wakeDelayMs(config, m.urgency) === 0;
}

/**
 * The pending messages that may start a model turn of the standing session `row` (a team lead
 * or the EM) at `now`. `pending` is already filtered to the messages that point to its pane.
 * An ask, a reply, a message from a person and a message whose urgency is due at once are due.
 * Any other message is due when it is at least `hook.batch_minutes` old; with 0 minutes all are.
 * The tick's pointer, the prompt hook and `devd inbox --wait` all use this one function.
 */
export function dueFor<
  T extends Pick<MessageRow, "created_at" | "urgency" | "type" | "reply_to" | "from_addr">,
>(row: Pick<SessionRow, "role">, pending: readonly T[], config: Partial<Config>, now: number): T[] {
  // The operator session keeps the urgency delay: the batch time belongs to a lead and the EM.
  if (row.role === "operator") return pending.filter((m) => messageIsDue(m, config, now));
  const minutes = hookBatchMinutes(config, row.role === "em" ? "em" : "tl");
  return pending.filter((m) => {
    if (minutes === 0 || m.type === "ask" || m.reply_to !== null || m.from_addr === "owner")
      return true;
    const urgency = m.urgency ?? "high";
    if (urgency === "high") return messageIsDue(m, config, now);
    if (wakeDelayMs(config, urgency) === 0) return true;
    return now >= m.created_at + minutes * MINUTE_MS;
  });
}
