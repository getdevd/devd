import type { EventRow, Store } from "../core/store.ts";
import type { SlotCtx } from "./finish.ts";

/** What a wait stores: what it waits for, who acts, what clears it and what that owner does next. */
export type Wait = {
  readonly to: string;
  readonly project: string;
  readonly prerequisite: string;
  readonly owner: string;
  readonly clearsOn: string;
  readonly next: string;
};

const str = (v: unknown): string => (typeof v === "string" ? v : "");

const waitOf = (e: EventRow): Wait => ({
  to: str(e.data.to),
  project: str(e.data.project),
  prerequisite: str(e.data.prerequisite),
  owner: str(e.data.owner),
  clearsOn: str(e.data.clears_on),
  next: str(e.data.next),
});

/** The waits with no wake sent: `wait.cleared` ends one. */
function openWaits(store: Store): { id: number; wait: Wait }[] {
  const events = store.eventsOfKind("wait.recorded", "wait.cleared");
  const open = new Map<number, Wait>();
  for (const e of events) {
    if (e.kind === "wait.recorded") open.set(e.id, waitOf(e));
    else open.delete(Number(e.data.wait));
  }
  return [...open].map(([id, wait]) => ({ id, wait }));
}

/**
 * Records a wait unless one with the same target and prerequisite is open or already cleared.
 * True when it was new. The check and the append are one call with no await between.
 */
export function recordWait(store: Store, wait: Wait): boolean {
  const same = store
    .eventsOfKind("wait.recorded")
    .some((e) => e.data.to === wait.to && e.data.prerequisite === wait.prerequisite);
  if (same) return false;
  store.appendEvent("wait.recorded", {
    to: wait.to,
    project: wait.project,
    prerequisite: wait.prerequisite,
    owner: wait.owner,
    clears_on: wait.clearsOn,
    next: wait.next,
  });
  return true;
}

/** True when the card's newest move is to Done: a card reopened since is not landed. */
const landed = (store: Store, card: string): boolean =>
  store.cardEvents(card).findLast((e) => e.kind === "card.moved")?.data.state === "done";

/**
 * Wakes the owner of each wait of the project whose clearing card is Done, once. The owner's
 * message and the clear are one write, so a restart can neither lose the wake nor repeat it; the
 * tick delivers the stored message as it does any other.
 */
export function wakeClearedWaits(ctx: SlotCtx, project: string): void {
  for (const { id, wait } of openWaits(ctx.store)) {
    if (wait.project !== project || !landed(ctx.store, wait.clearsOn)) continue;
    ctx.store.atomicallyNow(() => {
      ctx.store.addDevdMessage({
        kind: wait.owner.startsWith("tl:")
          ? "wait-cleared-lead"
          : wait.owner === "em"
            ? "wait-cleared-em"
            : "wait-cleared",
        type: "message",
        from: "devd",
        to: wait.owner,
        text: `devd tick: ${wait.prerequisite} landed (${wait.clearsOn} is Done). Next: ${wait.next}`,
      });
      ctx.store.appendEvent("wait.cleared", { wait: id, card: wait.clearsOn });
    });
    ctx.tally.acted++;
  }
}
