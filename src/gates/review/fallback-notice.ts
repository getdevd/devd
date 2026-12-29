import type { Clock } from "../../core/clock.ts";
import type { Store } from "../../core/store.ts";
import type { FallbackNotice } from "./fallback.ts";

/** What the notice says and when: the wire form of a `FallbackNotice` with its time. */
export type FallbackTell = {
  readonly review: string;
  readonly stopped: string;
  readonly until: string | null;
  readonly answered: string;
  readonly at: number;
};

/** The wire form of a notice: its reset as an ISO time, and the time it was made. */
export const tellOf = (n: FallbackNotice, at: number): FallbackTell => ({
  review: n.review,
  stopped: n.stopped,
  until: n.until === null ? null : n.until.toISOString(),
  answered: n.answered,
  at,
});

/**
 * Tells the EM, for the record, that a backup reviewer answered after a quota stop. One message
 * per UTC day of `tell.at`: `sendOnce` keys it by the day, so each call that shares only the
 * store sends the first and no more.
 */
export function sendFallbackTell(store: Store, tell: FallbackTell): boolean {
  const day = new Date(tell.at).toISOString().slice(0, 10);
  const until = tell.until === null ? "unknown" : `${tell.until.slice(0, 16)}Z`;
  return store.sendOnce(
    "review.fallback-told",
    { key: `review-fallback:${day}`, card: "review" },
    {
      kind: "review-fallback",
      type: "message",
      to: "em",
      text: `FYI: the reviewer ${tell.stopped} is out of quota until ${until}. The ${tell.review} review was answered by the backup reviewer ${tell.answered}. The backup is allowed and no spend question is needed. Nothing needs doing.`,
    },
  );
}

/**
 * The sink of a fallback reviewer on the store that holds the messages. A store error is
 * dropped: the review is answered, and a missing note is not a failed review.
 */
export function fallbackNotice(store: Store, clock: Clock): (n: FallbackNotice) => void {
  return (n) => {
    try {
      sendFallbackTell(store, tellOf(n, clock.now()));
    } catch {
      // A note that cannot be written is only a missing note.
    }
  };
}
