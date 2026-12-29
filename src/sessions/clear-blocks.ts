import { capOf, type Store } from "../core/store.ts";

export const REBASE_MESSAGE =
  "The card does not rebase onto the default branch. Follow the rebase-conflict step of your role file; block again only if a conflict is outside the card's scope.";

/** The block event of the session on the card, and the operation that came last before it. */
export function blockOf(store: Store, card: string, sessionId: string) {
  const all = store.cardEvents(card);
  const at = all.findLastIndex((e) => e.kind === "card.blocked" && e.data.session === sessionId);
  const block = all[at];
  if (block === undefined) return null;
  const kinds = ["review.call", "review.refused", "ship.call"];
  const operation = all.slice(0, at).findLast((e) => kinds.includes(e.kind));
  return operation === undefined ? null : { block, operation };
}

type Operation = NonNullable<ReturnType<typeof blockOf>>;

export function isRebaseConflict(operation: Operation["operation"]): boolean {
  const { outcome, reason } = operation.data;
  return (
    operation.kind === "ship.call" &&
    outcome === "refused" &&
    typeof reason === "string" &&
    reason.startsWith("rebase-conflict")
  );
}

/** The review cap that holds a resume: which gate, its cap and the rounds used. */
export type CapHold = { readonly gate: string; readonly cap: number; readonly attempts: number };

/** The review gate of the card and whether its cap is above the rounds used. */
export function capState(store: Store, card: string): CapHold & { readonly cleared: boolean } {
  const b = store.reviewBudget(card);
  const rebase = b.rebased_at !== null || b.rebase_rounds_used > 0;
  const cap = capOf(rebase ? "rebase" : "normal", b);
  const attempts = rebase ? b.rebase_rounds_used : b.rounds_used;
  return {
    gate: rebase ? "rebase-review-cap" : "review-cap",
    cap,
    attempts,
    cleared: cap > attempts,
  };
}

/**
 * The cap that still holds a session blocked by a review cap: its newest block, not resumed
 * since, names the cap in its reason, follows a `cap-reached` refusal or a FAIL verdict with no resume of the session after it, and the cap is not above the
 * rounds used. Null for any other block, and for a cleared cap.
 */
export function capHoldOf(store: Store, card: string, sessionId: string): CapHold | null {
  const found = blockOf(store, card, sessionId);
  if (found === null) return null;
  const { block, operation } = found;
  // The block names the cap in its reason, after a cap refusal or the last-round FAIL.
  const named = /^review cap reached/i.test(String(block.data.reason ?? ""));
  const ofCap =
    (operation.kind === "review.refused" &&
      (operation.data.reason === "cap-reached" ||
        operation.data.reason === "rebase-cap-reached")) ||
    (operation.kind === "review.call" && operation.data.outcome === "FAIL");
  if (!named || !ofCap) return null;
  // The refusal belongs to this block only when the session ran no resume between them and
  // none since: a session that went on after the refusal blocked for another reason.
  const resumed = store
    .eventsOfKind({ after: operation.id }, "session.resume")
    .some((e) => e.data.session === sessionId);
  if (resumed) return null;
  const state = capState(store, card);
  return state.cleared ? null : { gate: state.gate, cap: state.cap, attempts: state.attempts };
}

export const capHoldText = (card: string, h: CapHold): string =>
  `${card} is blocked by the ${h.gate}: cap ${h.cap}, attempts ${h.attempts}; raise the cap (devd review raise-cap) before the resume`;
