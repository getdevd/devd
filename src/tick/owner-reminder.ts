import { type Config, ownerReminderMinutes } from "../core/config.ts";
import { requestFinished } from "../core/owner-need.ts";
import type { MessageRow, Store } from "../core/store.ts";

export const OWNER_REMINDER_PREFIX = "owner-reminder:";
const TEXT_CHARS = 120;

/** A request to the owner that the reminder lists: an open ask, or a BLOCKED tell not yet cleared. */
export type OwnerRequest = MessageRow & { readonly group: string };

/**
 * The requests to the owner that are still open: each ask that is not closed or answered, and
 * each tell that holds the owner-must-clear flag or the BLOCKED class, until the owner answers
 * it (a message from the owner that replies to it) or the EM closes it with a reason
 * (`devd ack <id> --reason`). Escalation copies are not listed. A request that a tick notice
 * raised is grouped by the notice key (kind and session), so repeats fold; any other request
 * is grouped by sender, card and text. With `config`, a request that names one or more cards
 * that are all Done or Canceled is left out, by the rule of the digest.
 */
export function openOwnerRequests(store: Store, config?: Config): OwnerRequest[] {
  const closed = messagesNamedBy(store, "owner.request-closed", () => true);
  const flagged = messagesNamedBy(
    store,
    "owner.push-class",
    (d) => d.owner_must_clear === true || d.class === "BLOCKED",
  );
  const keys = noticeKeys(store);
  const flaggedIds = [...flagged].filter((id): id is number => typeof id === "number");
  const answered = store.repliedIds("owner", "em", flaggedIds);
  const open: OwnerRequest[] = [];
  for (const m of candidateRows(store, flaggedIds)) {
    // A row is the owner's when it is at the owner, or when a notice flag names it (a notice from
    // devd's own code is stored at em).
    const flaggedRow = m.type === "message" && flagged.has(m.id);
    if ((m.to_addr !== "owner" && !flaggedRow) || m.escalated_from != null || closed.has(m.id))
      continue;
    const isOpen =
      m.type === "ask"
        ? m.closed_at == null && !store.hasReply(m.id)
        : flagged.has(m.id) && !answered.has(m.id);
    if (isOpen) open.push({ ...m, group: keys.get(m.text) ?? shapeOf(m) });
  }
  return config === undefined ? open : open.filter((m) => !requestFinished(store, config, m));
}

/**
 * The only rows that can be open, oldest first: the open asks to the owner, and the messages
 * to or from the owner or em that a flag names. No other row of the history can be open.
 */
function candidateRows(store: Store, flaggedIds: readonly number[]): MessageRow[] {
  const rows = new Map<number, MessageRow>();
  for (const m of store.openAsksTo("owner")) rows.set(m.id, m);
  for (const m of store.messagesByIds(flaggedIds))
    if ([m.to_addr, m.from_addr].some((a) => a === "owner" || a === "em")) rows.set(m.id, m);
  return [...rows.values()].sort((a, b) => a.id - b.id);
}

/** A measurement: a number with a unit, such as `95 percent` or `40 min`. */
const MEASURE =
  /\b\d+(?:\.\d+)?\s?(?:%|percent|minutes?|min|seconds?|sec|s|hours?|h|days?|GB|MB|KB)(?![\w-])/gi;

/** The senders of alerts: devd's own checks. A request from any other sender is never folded by measurement. */
const ALERT_SENDERS: readonly string[] = ["poll", "tick", "devd"];

/**
 * The group of a request with no tick notice: sender, card and text. For an alert of devd's own
 * checks, each measurement is masked, so repeats whose figures change fold. A request from a
 * session keeps its whole text, so two different requests stay two lines.
 */
function shapeOf(m: MessageRow): string {
  const text = ALERT_SENDERS.includes(m.from_addr) ? m.text.replace(MEASURE, "#") : m.text;
  return `${m.from_addr}\n${m.card_id ?? ""}\n${text}`;
}

/** The ids of the messages that events of `kind` name, when `keep` accepts the event data. */
function messagesNamedBy(
  store: Store,
  kind: string,
  keep: (data: Record<string, unknown>) => boolean,
): Set<unknown> {
  return new Set(
    store
      .eventsOfKind(kind)
      .filter((e) => keep(e.data))
      .map((e) => e.data.message),
  );
}

/** The notice key (kind and session) of each text a tick notice told the owner. */
function noticeKeys(store: Store): Map<string, string> {
  const keys = new Map<string, string>();
  for (const e of store.eventsOfKind("tick.notice"))
    if (e.data.to === "owner" && typeof e.data.text === "string" && typeof e.data.key === "string")
      keys.set(e.data.text, e.data.key);
  return keys;
}

type Line = { ids: number[]; card: string | null; created_at: number; text: string };

/** Folds requests of one group into one line with a count. */
function fold(requests: OwnerRequest[]): Line[] {
  const lines = new Map<string, Line>();
  for (const m of requests) {
    const line = lines.get(m.group);
    if (line === undefined)
      lines.set(m.group, {
        ids: [m.id],
        card: m.card_id ?? null,
        created_at: m.created_at,
        text: m.text,
      });
    else line.ids.push(m.id);
  }
  return [...lines.values()];
}

function lineText(line: Line, now: number): string {
  const age = Math.floor((now - line.created_at) / 60_000);
  const text = line.text.replace(/\s+/g, " ").trim().slice(0, TEXT_CHARS);
  const count = line.ids.length > 1 ? ` (x${line.ids.length})` : "";
  const ids = line.ids.length > 1 ? `ids ${line.ids.join(",")}` : `id ${line.ids[0]}`;
  return `${ids} | card ${line.card ?? "-"} | ${age} min | ${text}${count}`;
}

/**
 * Rule: while an owner request is open, sends the running EM one message every
 * `em.owner_reminder_minutes` that lists each open request. The period counts from the
 * latest reminder, or from the oldest open request when it is newer. Sends nothing when no
 * request is open. Returns the id of the stored message, or null.
 */
export function remindEmOfOwnerRequests(store: Store, config: Config, now: number): number | null {
  if (!store.runningSessions().some((s) => s.role === "em")) return null;
  const open = openOwnerRequests(store, config);
  const oldest = open[0];
  if (oldest === undefined) return null;
  const last = store.newestMessageWithPrefix("em", OWNER_REMINDER_PREFIX, "tick");
  const base = Math.max(last?.created_at ?? 0, oldest.created_at);
  if (now - base < ownerReminderMinutes(config) * 60_000) return null;
  const text = `${OWNER_REMINDER_PREFIX} the owner has not answered these requests. In the same turn, say each one to the owner in your chat reply, one line each with what is needed. Act on any request you can clear yourself. When a request needs no answer, close it with devd ack <id> --reason "<why>"; devd lists a closed request no more, and the owner's stored answer also closes it.\n${fold(
    open,
  )
    .map((l) => lineText(l, now))
    .join("\n")}`;
  return store.addDevdMessage({
    kind: "owner-reminder",
    type: "message",
    from: "tick",
    to: "em",
    text,
  });
}
