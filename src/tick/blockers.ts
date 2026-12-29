import { engineerName, storedKey } from "../core/ids.ts";
import type { Store } from "../core/store.ts";
import { type Park, parkExpired, parkText } from "./park.ts";

/** Why a card cannot start. `decision` and `unknown` come from the same computation. */
type BlockerKind = "slots" | "dependency" | "park" | "review" | "decision" | "unknown";

/**
 * A computed blocker: the card, the head of its chain, the reason, the existing record it
 * rests on, and the concrete condition that clears it.
 */
export type Blocker = {
  readonly card: string;
  readonly head: string;
  readonly kind: BlockerKind;
  /** The existing record the reason rests on: a dependency, a park, a review, an ask or a slot count. */
  readonly ref: string;
  readonly condition: string;
};

/** One card of the open graph as the tracker shows it. */
type GraphNode = {
  readonly id: string;
  readonly state: string;
  /** The ids of the blockers that are not done. */
  readonly blockers: readonly string[];
  /** False when the tracker has more blockers than were read. */
  readonly complete: boolean;
};

/** What the computation reads. Every field is an existing record or a tracker read. */
export type BlockerFacts = {
  readonly graph: ReadonlyMap<string, GraphNode>;
  readonly parks: ReadonlyMap<string, Park>;
  readonly now: number;
  /** Free worker slots. Null when the project has no machine list: capacity is not checked. */
  readonly room: number | null;
  /** True when the card's latest spec review is a PASS. */
  readonly specPassed: (card: string) => boolean;
  /** The id and recipient of an unanswered ask of the card's Engineer, or null. */
  readonly openAsk: (card: string) => { id: number; to: string } | null;
  /** The name of the tracker's Backlog state: a card there has no spec PASS yet. */
  readonly backlog: string;
  /** The name of the tracker's Todo state. */
  readonly ready: string;
  readonly done: string;
};

/**
 * The heads of every open dependency chain of `card`: a head is a card that is parked, cannot be
 * read, or has no open blocker left. A card with no open blocker is its own head.
 */
function chainHeads(card: string, f: BlockerFacts): string[] {
  const heads = new Set<string>();
  const done = new Set<string>();
  const path = new Set<string>();
  const walk = (id: string): void => {
    // A card on the current path is a cycle: it is a head the check marks as unknown.
    if (path.has(id)) heads.add(id);
    if (path.has(id) || done.has(id)) return;
    path.add(id);
    const node = f.graph.get(id);
    const blockers = node === undefined || !node.complete ? [] : node.blockers;
    if (f.parks.has(id) || blockers.length === 0) heads.add(id);
    else for (const b of blockers) walk(b);
    path.delete(id);
    done.add(id);
  };
  walk(card);
  return [...heads];
}

/**
 * Computes why `card` cannot start: one blocker per chain head, or an empty list when nothing
 * blocks it. Each head names its own reason in a fixed order: park, unknown, decision, review,
 * slots, dependency. Nothing is read from comments.
 */
export function computeBlockers(card: string, f: BlockerFacts): Blocker[] {
  const found: Blocker[] = [];
  for (const head of chainHeads(card, f)) {
    const b = headBlocker(card, head, f);
    if (b !== null) found.push(b);
  }
  return found;
}

function headBlocker(card: string, head: string, f: BlockerFacts): Blocker | null {
  const park = f.parks.get(head);
  if (park !== undefined) return parkBlocker(card, head, park, f.now);
  const node = f.graph.get(head);
  if (node === undefined)
    return unknown(card, head, `${head} is not in the tracker read; its state cannot be checked`);
  if (!node.complete)
    return unknown(card, head, `the tracker did not return every blocker of ${head}`);
  if (node.blockers.length > 0)
    return unknown(card, head, `${head} depends on itself through a cycle of open blockers`);
  const ask = f.openAsk(head);
  if (ask !== null)
    return {
      card,
      head,
      kind: "decision",
      ref: `ask ${ask.id} to ${ask.to}`,
      condition: `${ask.to} replies to ask ${ask.id}; an acknowledgement alone is not a reply`,
    };
  if ((node.state === f.backlog || node.state === f.ready) && !f.specPassed(head))
    return {
      card,
      head,
      kind: "review",
      ref: `spec review of ${head}`,
      condition: `${head} gets a passed spec review`,
    };
  if (f.room !== null && f.room <= 0)
    return {
      card,
      head,
      kind: "slots",
      ref: "free worker slots: 0",
      condition: "a worker slot is free",
    };
  if (head === card) return null;
  return {
    card,
    head,
    kind: "dependency",
    ref: `dependency ${card} on ${head}`,
    condition: `${head} reaches ${f.done}`,
  };
}

function parkBlocker(card: string, head: string, p: Park, now: number): Blocker {
  const expired = parkExpired(p, now);
  return {
    card,
    head,
    kind: "park",
    ref: `park of ${head} (${parkText(p)})`,
    condition: expired
      ? `the park expired at ${new Date(p.until ?? 0).toISOString()}; the operator lifts or renews it with devd card unpark/park`
      : `the operator lifts the park with devd card unpark ${head}${p.until === null ? "" : ` or it is renewed after ${new Date(p.until).toISOString()}`}`,
  };
}

const unknown = (card: string, head: string, why: string): Blocker => ({
  card,
  head,
  kind: "unknown",
  ref: why,
  condition: `a person checks ${head} and says what clears it`,
});

/** The first unanswered ask of the card's Engineer, from the message records. */
export function openAskOf(store: Store, card: string): { id: number; to: string } | null {
  const ask = store.unansweredAsksFrom([engineerName(storedKey(card))])[0];
  return ask === undefined ? null : { id: ask.id, to: ask.to_addr };
}

/** Blockers grouped by head, in first-seen order. */
function byHead(blockers: readonly Blocker[]): { head: Blocker; cards: string[] }[] {
  const groups = new Map<string, { head: Blocker; cards: string[] }>();
  for (const b of blockers) {
    const g = groups.get(b.head);
    if (g === undefined) groups.set(b.head, { head: b, cards: [b.card] });
    else g.cards.push(b.card);
  }
  return [...groups.values()];
}

/** One line per chain head: the head, the reason, its record, the clearing condition, the cards behind it. */
export function blockerLines(blockers: readonly Blocker[]): string {
  return byHead(blockers)
    .map(({ head: h, cards }) => {
      const behind = cards.filter((c) => c !== h.head);
      const tail = behind.length === 0 ? "" : `; blocks ${behind.join(", ")}`;
      return `${h.head} (${h.kind}: ${h.ref}; clears when ${h.condition})${tail}`;
    })
    .join("; ");
}
