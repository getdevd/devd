import { HQ_MACHINE } from "../core/config.ts";
import {
  addOwnerNeed,
  closeOwnerNeed,
  type OwnerNeed,
  unmetOwnerNeeds,
} from "../core/owner-need.ts";
import type { SessionRow, Store } from "../core/store.ts";
import { ownedBy } from "../sessions/target.ts";

/** The fixed subject of the owner need of a stuck chief of staff. */
const COS_SUBJECT = "chief-of-staff";

/** What opened the need: a triage verdict, the wake cap, or a wake that stays refused. It decides what closes the need. */
export type CosOrigin = "triage" | "wake-cap" | "wake-refused";

const KIND = "human-action";
const REASON_MAX = 300;

/** True for the owner need of a stuck chief of staff: kind `human-action`, subject `chief-of-staff`. */
export const isCosNeed = ({ card, kind }: Pick<OwnerNeed, "card" | "kind">): boolean =>
  card === COS_SUBJECT && kind === KIND;

const originOf = (n: OwnerNeed): string | null => n.resource;

/** The open need of the chief of staff, or undefined. */
const openCosNeed = (store: Store): OwnerNeed | undefined => unmetOwnerNeeds(store).find(isCosNeed);

/**
 * Keeps one owner need for the stuck chief of staff `row`. While one is open a repeat adds
 * nothing. The need says why, how many messages wait and how to see the screen.
 */
export function openCosStuck(store: Store, row: SessionRow, origin: CosOrigin, why: string): void {
  store.atomicallyNow(() => {
    if (openCosNeed(store) !== undefined) return;
    const waiting = store.pendingMessages(ownedBy(row)).length;
    const reason = why.replace(/\s+/g, " ").trim().slice(0, REASON_MAX);
    addOwnerNeed(store, {
      card: COS_SUBJECT,
      what: `the chief of staff is stuck: ${reason}. ${waiting} message${waiting === 1 ? "" : "s"} wait for it. See its screen with: devd pane ${row.name}`,
      env: null,
      machine: HQ_MACHINE,
      project: null,
      by: "devd",
      kind: KIND,
      resource: origin,
    });
  });
}

/**
 * Closes the open need of the chief of staff. With `origins`, only a need that one of them
 * opened closes; with none, any need closes.
 */
export function closeCosStuck(
  store: Store,
  reason: string,
  origins?: readonly CosOrigin[],
): boolean {
  const need = openCosNeed(store);
  if (need === undefined) return false;
  if (origins !== undefined && !origins.some((o) => o === originOf(need))) return false;
  return closeOwnerNeed(store, need.id, "devd", reason);
}
