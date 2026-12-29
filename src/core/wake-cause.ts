import type { MessageKind } from "./message-kinds.ts";

/** The causes of a TL wake, in the order that ranks a wake with several kinds. */
export const WAKE_CAUSES: readonly string[] = [
  "inbox",
  "tick",
  "engineer-ended",
  "hook",
  "owner",
  "em",
  "other",
];

/** A wake with no message has this cause. It ranks after all of WAKE_CAUSES. */
const NO_MESSAGE_CAUSE = "none";

/**
 * The cause of one wake: the earliest in WAKE_CAUSES of the kinds delivered in it. A kind
 * that is not in the list counts as `other`. No kind at all is `none`.
 */
export function wakeCause(kinds: readonly string[]): string {
  if (kinds.length === 0) return NO_MESSAGE_CAUSE;
  const rank = kinds.map((k) => {
    const i = WAKE_CAUSES.indexOf(k);
    return i === -1 ? WAKE_CAUSES.length - 1 : i;
  });
  return WAKE_CAUSES[Math.min(...rank)] ?? "other";
}

/**
 * The cause of one message, read from its stored kind. A send between sessions is `inbox`, or
 * `em` from the EM; a line the owner typed is `owner`; the end of an Engineer is `engineer-ended`;
 * every other kind is a notice from devd's own code, `tick`. A stored row with no kind (from
 * before every write had one) is `other`. The text is never read.
 */
export function messageKind(m: {
  readonly from_addr: string;
  readonly message_kind?: MessageKind | null | undefined;
}): string {
  const kind = m.message_kind ?? null;
  if (kind === null) return "other";
  switch (kind) {
    case "owner-line":
      return "owner";
    case "session-ask":
    case "session-tell":
    case "session-answer":
      return m.from_addr === "em" ? "em" : "inbox";
    case "engineer-ended-done":
    case "engineer-ended-blocked":
    case "engineer-ended-other":
      return "engineer-ended";
    default:
      return "tick";
  }
}
