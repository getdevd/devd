import type { Store } from "../core/store.ts";
import { readCardState } from "../sessions/admit.ts";
import { resumesForMessages } from "../sessions/lifecycle.ts";
import { addressOf } from "../sessions/target.ts";
import { openReplyAsk } from "../tick/open-wait.ts";

const quote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;

/** What a send prints: `refused` is the not-delivered line; `resume` the line for a reply its stop waits for. */
export type SendJudgment = { readonly refused: string | null; readonly resume: string | null };

/** The judgment of a send that is not judged: nothing is refused or announced. */
export const NOT_JUDGED: SendJudgment = { refused: null, resume: null };

/**
 * The judgment of a send: the not-delivered line, plus the line for a reply to the ask that the stopped Engineer
 * waits on (`reply:<ask id>`): devd resumes it, so the send is not refused. Only a send with that
 * `replyTo` gets it; the check for a closed card or a replaced session still comes first.
 */
export function judgeSend(
  store: Store,
  target: string,
  text: string,
  replyTo?: number,
): SendJudgment {
  const line = judge(store, target, text, replyTo);
  return typeof line === "string"
    ? { refused: line, resume: null }
    : { refused: null, resume: line === null ? null : line.resume };
}

/**
 * The line a send prints when its stored message will not be read: the target session is
 * stopped (the line gives the command that delivers it), or it can never act (its card is
 * over, or a newer session took its place; no command). Null when the target is live, devd
 * resumes it for the message itself, or it is no session, as with `owner`. A role name means its
 * live session; with none live, the newest.
 */
function judge(
  store: Store,
  target: string,
  text: string,
  replyTo: number | undefined,
): string | null | { readonly resume: string } {
  const rows = store.listSessions();
  const named = rows.filter((r) => addressOf(r) === target);
  const s = rows.find((r) => r.session_id === target) ?? named.find((r) => r.status !== "gone");
  const found = s ?? named.at(-1);
  if (found === undefined || found.status !== "gone") return null;
  // The chief of staff reads this address: the message is delivered, not held.
  const standIn = store.standInAddresses();
  if (standIn.includes(target) || standIn.includes(addressOf(found))) return null;
  const same = rows.filter((r) => addressOf(r) === addressOf(found));
  if (same.at(-1)?.session_id !== found.session_id)
    return `not delivered: ${found.name} was replaced by a newer session; ${target} will not read it`;
  if (found.role === "engineer" && found.card_id !== null)
    if (readCardState(found.card_id, { store }, []) === "over")
      return `not delivered: ${found.name} cannot act: ${found.card_id} is closed`;
  // Devd resumes this row for its messages itself: the message is delivered, not held.
  if (resumesForMessages(found, store)) return null;
  if (
    replyTo !== undefined &&
    found.role === "engineer" &&
    openReplyAsk(store, found.session_id) === replyTo
  )
    return { resume: `devd will resume ${found.name} at the next free slot` };
  // A manual Engineer resume with a pending message needs `--message` as its instruction.
  return `not delivered: ${found.name} is stopped; to deliver, run: devd resume ${found.name} --message ${quote(text)}`;
}
