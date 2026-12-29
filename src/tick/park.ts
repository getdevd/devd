import { storedCardGaps } from "../core/card-gaps.ts";
import type { Config } from "../core/config.ts";
import { cardRef } from "../core/ids.ts";
import {
  cardOwnerNeeds,
  type OwnerNeed,
  unmetOwnerNeeds,
  waitingOnOwner,
} from "../core/owner-need.ts";
import { isEmRole, mayActAs } from "../core/role-rank.ts";
import type { EventRow, Store } from "../core/store.ts";
import { keyIn, type OpenConnection, readCard, selectConnection } from "../trackers/cards.ts";

/** The `by` of a park that an unmet owner need makes. */
export const OWNER_NEED_PARK = "owner-need";

/** The roles whose session may set a park, and `owner` for a call outside any session. */
export const PARK_ROLES: readonly string[] = ["em", "tl", "planner", "operator"];

/** A park that has no stored `until` ends this long after it is set, unless its role is owner. */
export const DEFAULT_PARK_MS = 24 * 60 * 60 * 1000;
/** The longest a non-owner park may run. */
export const MAX_PARK_MS = 7 * DEFAULT_PARK_MS;

/** The named checks that may end a non-owner park. Never free text, never a model. */
export const PARK_CHECKS: readonly string[] = ["spec-review-passes", "repo-keys-resolve"];
export const isParkCheck = (v: string): boolean => PARK_CHECKS.includes(v);

/** A park the operator set on a card: a structured field, never read from a comment. */
export type Park = {
  /** The id of the `card.parked` event. */
  readonly id: number;
  readonly card: string;
  /** The devd project the park was set in. */
  readonly project: string;
  /** Free text of the operator. It is operator input, not a computed fact. */
  readonly reason: string;
  readonly by: string;
  /** When the park expires, in ms since the epoch; null for no expiry. */
  readonly until: number | null;
  /** The card this park waits for; null when the park names none. */
  readonly after?: string | null;
  /** The role of the setter: `owner`, a role of PARK_ROLES, or `unknown` for an event with none. */
  readonly role?: string;
  /** The named check that ends the park when it passes; null for none. */
  readonly check?: string | null;
  readonly at: number;
};

const text = (v: unknown, otherwise: string): string => (typeof v === "string" ? v : otherwise);

/** An unmet owner need holds its card like a park; a park the operator set stays as it is. */
function addOwnerNeedParks(store: Store, parks: Map<string, Park>, project?: string): void {
  for (const n of unmetOwnerNeeds(store)) {
    if (parks.has(n.card)) continue;
    if (project !== undefined && n.project !== null && n.project !== project) continue;
    parks.set(n.card, ownerNeedPark(n, project ?? ""));
  }
}

const ownerNeedPark = (n: OwnerNeed, project: string): Park => ({
  id: n.id,
  card: n.card,
  project: n.project ?? project,
  reason: waitingOnOwner(n),
  by: OWNER_NEED_PARK,
  until: null,
  after: null,
  role: "owner",
  at: n.at,
});

const parkFromEvent = (e: EventRow): Park => ({
  id: e.id,
  card: text(e.data.card, ""),
  project: text(e.data.project, ""),
  reason: text(e.data.reason, ""),
  by: text(e.data.by, "unknown"),
  until: typeof e.data.until === "number" ? e.data.until : null,
  after: typeof e.data.after === "string" ? e.data.after : null,
  role: text(e.data.role, "unknown"),
  check: typeof e.data.check === "string" ? e.data.check : null,
  at: e.at,
});

/** The cards that are parked now: the newest park of a card, unless an unpark came after it. */
export function activeParks(store: Store, project?: string): Map<string, Park> {
  const parks = new Map<string, Park>();
  for (const e of store.eventsOfKind("card.parked", "card.unparked")) {
    const card = e.data.card;
    if (typeof card !== "string") continue;
    if (project !== undefined && e.data.project !== project) continue;
    if (e.kind === "card.unparked") {
      parks.delete(card);
      continue;
    }
    parks.set(card, parkFromEvent(e));
  }
  addOwnerNeedParks(store, parks, project);
  return parks;
}

export const recordPark = (
  store: Store,
  p: {
    card: string;
    project: string;
    reason: string;
    by: string;
    until: number | null;
    after?: string;
    cause?: string;
    role?: string;
    check?: string;
  },
): void => {
  store.appendEvent("card.parked", { ...p });
};

export const recordUnpark = (
  store: Store,
  card: string,
  project: string,
  by: string,
  after?: string,
  cause?: string,
): void => {
  store.appendEvent("card.unparked", {
    card,
    project,
    by,
    ...(after === undefined ? {} : { after }),
    ...(cause === undefined ? {} : { cause }),
  });
};

/** The `cause` of a park that devd set for an Engineer with no progress. */
export const NO_PROGRESS_CAUSE = "no-progress";

/** True for a park whose end the tick may bring: not the owner's, not an owner need's. */
export const endsByItself = (p: Park): boolean => p.role !== "owner" && p.by !== OWNER_NEED_PARK;

/** When the park ends by time: its `until`; a non-owner park with none ends 24 hours after it began. */
export const parkEnd = (p: Park): number | null =>
  p.until ?? (endsByItself(p) ? p.at + DEFAULT_PARK_MS : null);

/** True when the park has an end that has passed. A park of the owner stays until lifted. */
export const parkExpired = (p: Park, now: number): boolean => {
  const end = parkEnd(p);
  return end !== null && end <= now;
};

/** The park as text for a TL: the operator's words are labelled as such. */
export function parkText(p: Park): string {
  const end = parkEnd(p);
  const until = end === null ? "no expiry" : `until ${new Date(end).toISOString()}`;
  return `parked by ${p.by} (${p.role ?? "unknown"}), ${until}; operator note: "${p.reason}"`;
}

/** The reason line of a parked card: "owner hold" only for the owner. */
export const parkLine = (p: Park): string =>
  p.role === "owner" ? `owner hold: ${p.reason}` : `parked by ${p.role ?? "unknown"}: ${p.reason}`;

/** The role of the session that set a park, or null when the operator (no session) set it. */
export const setterRole = (store: Store, p: Park): string | null => {
  try {
    return store.getSession(p.by)?.role ?? null;
  } catch {
    return null;
  }
};

/**
 * The key a card is stored under in the project: a key stays, a bare tracker id gets the
 * namespace of the project's connection. Without a config or a connection the card stays.
 */
export function parkKey(
  config: Config | undefined,
  project: string | undefined,
  card: string,
): string {
  if (config === undefined || project === undefined) return card;
  const selected = selectConnection(config, project);
  return selected.ok ? keyIn(selected.value, card) : card;
}

/** The unmet owner needs of a card of the project, read by its key. */
export const ownerNeedsOf = (
  store: Store,
  config: Config | undefined,
  project: string | undefined,
  card: string,
): OwnerNeed[] => cardOwnerNeeds(store, parkKey(config, project, card));

/** The park of a card in the project now, read by its key; a bare id and a key answer alike. */
export function parkOf(
  store: Store,
  card: string,
  project: string | undefined,
  config?: Config,
): Park | null {
  if (project === undefined) return null;
  const key = parkKey(config, project, card);
  const event = store.latestParkEvent(key, project);
  if (event?.kind === "card.parked") return parkFromEvent(event);
  const need = cardOwnerNeeds(store, key).find((n) => n.project === null || n.project === project);
  return need === undefined ? null : ownerNeedPark(need, project);
}

/** True when the card is parked in the project now. One keyed read of the card's own events. */
export const isParked = (
  store: Store,
  card: string,
  project: string | undefined,
  config?: Config,
): boolean => parkOf(store, card, project, config) !== null;

/** The `by` of an unpark that the tick makes. */
export const TICK_UNPARK = "tick";

/** Lifts each park whose `--after` card is Done. The reason text is never read. */
export async function liftAfterParks(
  store: Store,
  open: OpenConnection,
  project: string,
): Promise<void> {
  for (const p of activeParks(store, project).values()) {
    if (p.after == null || p.by === OWNER_NEED_PARK) continue;
    const read = await readCard(open, cardRef(p.after));
    if (!read.ok) continue;
    if (read.value.state.name !== open.connection.states.done) continue;
    recordUnpark(store, p.card, project, TICK_UNPARK, p.after);
  }
}

/** True when the named check passes for the card's current text. */
export function parkCheckPasses(
  store: Store,
  config: Config,
  p: Park,
  description: string,
): boolean {
  if (p.check === "spec-review-passes") {
    return store.specPassed(p.card);
  }
  if (p.check === "repo-keys-resolve")
    return !storedCardGaps(config, store, p.project, p.card, description).some((g) =>
      g.startsWith("repo:"),
    );
  return false;
}

/**
 * Lifts each park of a non-owner whose check now passes or whose end has passed: one
 * `card.unparked` event, no message, no model. The cause is `check` when the check passes.
 */
export async function liftEndedParks(
  store: Store,
  open: OpenConnection | null,
  config: Config,
  project: string,
  now: number,
): Promise<void> {
  for (const p of activeParks(store, project).values()) {
    if (!endsByItself(p)) continue;
    const cause = (await checkPasses(store, open, config, p, now))
      ? "check"
      : parkExpired(p, now)
        ? "expired"
        : null;
    if (cause !== null) recordUnpark(store, p.card, project, TICK_UNPARK, undefined, cause);
  }
}

/** True when the park names a check and it passes on the card's text as the tracker holds it now. */
async function checkPasses(
  store: Store,
  open: OpenConnection | null,
  config: Config,
  p: Park,
  now: number,
): Promise<boolean> {
  if (p.check == null) return false;
  // With a connection the check reads the card as it is now; a failed read leaves it unpassed.
  const read = open === null ? null : await readCard(open, cardRef(p.card));
  if (read !== null && !read.ok) return false;
  // The text just read is the current text: store it, so a tracker edit moves the stored state
  // before the check reads it.
  if (open !== null && read?.ok)
    store.saveCardText({
      card_id: p.card,
      connection: open.name,
      title: read.value.title,
      description: read.value.description,
      saved_at: now,
    });
  const description = read?.ok ? read.value.description : store.latestCardText(p.card)?.description;
  return description !== undefined && parkCheckPasses(store, config, p, description);
}

/** Why the caller may not lift this park, or null: only the setter's rank or higher may. */
export function unparkRefusal(
  store: Store,
  caller: string,
  park: Park,
  project: string,
): string | null {
  const setter = setterRole(store, park);
  if (setter === null) {
    return caller === "operator" || isEmRole(store.getSession(caller)?.role)
      ? null
      : `${park.card} was parked by the operator; only the operator lifts it`;
  }
  const row = caller === "operator" ? null : store.getSession(caller);
  if (row !== null && !isEmRole(row.role) && row.project !== project)
    return `a session of project "${row.project ?? "none"}" may not lift a park of project "${project}"`;
  if (
    caller === "operator" ||
    (row !== null &&
      (setter === "em" || setter === "tl" || setter === "engineer") &&
      mayActAs(row.role, setter))
  )
    return null;
  return `${park.card} was parked by ${park.by} (${setter}); a ${row?.role ?? "unknown"} session may not lift it`;
}
