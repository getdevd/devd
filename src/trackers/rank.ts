import type { RankKey } from "../core/config.ts";
import type { TrackerCard } from "./tracker.ts";

/** Maps a tracker project id to the name of that project's current milestone. */
export type CurrentMilestones = ReadonlyMap<string, string>;

/** The fields of a card that the order reads. */
type Rankable = Pick<
  TrackerCard,
  "id" | "priority" | "kind" | "blocks" | "milestone" | "milestoneOrder" | "projectId" | "createdAt"
> & {
  /** True for a card in In Progress or In Review. Unset counts as not started. */
  readonly started?: boolean;
};

const urgentOrBroken = (c: Rankable): boolean =>
  c.priority === 1 || (c.kind === "bug" && c.blocks.some((b) => b.open && b.started));

/** True when the card gates a card that is started and open: its `blocks` holds such an entry. */
const blocksStarted = (c: Pick<Rankable, "blocks">): boolean =>
  c.blocks.some((b) => b.open && b.started);

const inCurrentMilestone = (c: Rankable, current: CurrentMilestones): boolean =>
  c.projectId !== null && c.milestone !== null && current.get(c.projectId) === c.milestone;

/** Priority 1 to 4 comes first in that order; 0 (none) comes after 4. */
const priorityKey = (c: Rankable): number => (c.priority === 0 ? 5 : c.priority);

/** The sort place of a priority number. */
const rankOf = (priority: number): number => (priority === 0 ? 5 : priority);

const openBlocks = (c: Rankable): number => c.blocks.filter((b) => b.open).length;

/** The sort keys of the pick order. `rank.keys` in the config lists them in order. */
export type { Rankable, RankKey };

/** The order a config without `rank.keys` uses. */
export const DEFAULT_RANK_KEYS: readonly RankKey[] = [
  "blocker",
  "urgent",
  "milestone",
  "bug",
  "priority",
  "unblocks",
  "age",
];

const byMilestone = (a: Rankable, b: Rankable, current: CurrentMilestones): number => {
  const byCurrent = Number(inCurrentMilestone(b, current)) - Number(inCurrentMilestone(a, current));
  if (byCurrent !== 0) return byCurrent;
  if (a.milestoneOrder === b.milestoneOrder) return 0;
  if (a.milestoneOrder === null) return 1;
  if (b.milestoneOrder === null) return -1;
  return a.milestoneOrder - b.milestoneOrder;
};

const COMPARE: Record<RankKey, (a: Rankable, b: Rankable, current: CurrentMilestones) => number> = {
  blocker: (a, b) => Number(blocksStarted(b)) - Number(blocksStarted(a)),
  urgent: (a, b) => Number(urgentOrBroken(b)) - Number(urgentOrBroken(a)),
  bug: (a, b) => Number(b.kind === "bug") - Number(a.kind === "bug"),
  milestone: byMilestone,
  priority: (a, b) => priorityKey(a) - priorityKey(b),
  unblocks: (a, b) => openBlocks(b) - openBlocks(a),
  age: (a, b) => a.createdAt - b.createdAt,
  started: (a, b) => Number(b.started === true) - Number(a.started === true),
};

/**
 * The one card order for a pick. A negative result puts `a` first. The keys run in the
 * order of `keys` (default: urgent or broken, milestone, bug, priority, more open cards
 * unblocked, older); a key that is not listed is not used. The id breaks the last tie.
 *
 * @public Tests and other callers compare two cards with it.
 */
export function compareCards(
  a: Rankable,
  b: Rankable,
  current: CurrentMilestones,
  keys: readonly RankKey[] = DEFAULT_RANK_KEYS,
): number {
  const byKeys = compareByKeys(a, b, current, keys);
  if (byKeys !== 0) return byKeys;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** The keys alone: 0 for a tie, so a caller can break it with its own rule. */
function compareByKeys(
  a: Rankable,
  b: Rankable,
  current: CurrentMilestones,
  keys: readonly RankKey[],
): number {
  for (const key of keys) {
    const result = COMPARE[key](a, b, current);
    if (result !== 0) return result;
  }
  return 0;
}

/** Blockers come first and started cards next: a started blocker, a blocker, a started card, the rest. */
const startTier = (c: Pick<Rankable, "blocks" | "started">): number =>
  (blocksStarted(c) ? 0 : 2) + (c.started === true ? 0 : 1);

/**
 * The order of cards that wait for a start of any kind: blocker, then started, then the rank
 * keys. 0 is a tie, which the caller breaks by wait and id.
 */
export function compareStart(
  a: Rankable,
  b: Rankable,
  current: CurrentMilestones,
  keys: readonly RankKey[] = DEFAULT_RANK_KEYS,
): number {
  return startTier(a) - startTier(b) || compareByKeys(a, b, current, keys);
}

/** The cards in pick order. It drops no card: later milestones fill the slots that are left. */
export function orderReady<T extends Rankable>(
  cards: readonly T[],
  current: CurrentMilestones,
  keys: readonly RankKey[] = DEFAULT_RANK_KEYS,
): T[] {
  return [...cards].sort((a, b) => compareCards(a, b, current, keys));
}

/**
 * The start order of cards that `orderReady` and `pinnedFirst` already ordered: cards that gate a
 * started open card come first, then started cards, then the rest. Each group keeps its order, so
 * a pin or a custom key list cannot put a card ahead of a blocker. Among blockers a started card comes
 * first. It reads one level of `blocks`.
 */
export function startOrder<T extends Pick<Rankable, "blocks" | "started">>(
  ordered: readonly T[],
): T[] {
  const tiers: T[][] = [[], [], [], []];
  for (const c of ordered) tiers[startTier(c)]?.push(c);
  return tiers.flat();
}

/**
 * Puts the pinned cards first, in pin order. A pinned card that is not in `cards` (not ready)
 * is skipped. A card an Engineer holds is not in the result at all, pinned or not. The other
 * cards keep their order.
 */
export function pinnedFirst<T extends { readonly id: string }>(
  cards: readonly T[],
  pins: readonly string[],
  held: ReadonlySet<string>,
  /** The stored id of a card, when the cards carry the tracker's own id. */
  idOf: (card: T) => string = (c) => c.id,
): T[] {
  const free = cards.filter((c) => !held.has(idOf(c)));
  const byId = new Map(free.map((c) => [idOf(c), c]));
  const first: T[] = [];
  for (const id of pins) {
    const card = byId.get(id);
    if (card !== undefined) first.push(card);
  }
  const picked = new Set(first);
  return [...first, ...free.filter((c) => !picked.has(c))];
}

/**
 * Puts the cards of `first` before the others; each group keeps its order. The repair card of a
 * red main goes first of every pick order: before pins, started blockers and started cards.
 */
export function repairFirst<T>(
  cards: readonly T[],
  first: ReadonlySet<string> | undefined,
  idOf: (card: T) => string,
): T[] {
  if (first === undefined || first.size === 0) return [...cards];
  return [...cards.filter((c) => first.has(idOf(c))), ...cards.filter((c) => !first.has(idOf(c)))];
}

/**
 * `pinnedFirst`, then `startOrder`, then the repair cards of `repairs` (by `idOf`): the order every
 * path that picks a next start uses.
 */
export function pinnedStart<T extends Pick<Rankable, "id" | "blocks" | "started">>(
  cards: readonly T[],
  pins: readonly string[],
  held: ReadonlySet<string>,
  idOf: (card: T) => string = (c) => c.id,
  repairs?: ReadonlySet<string>,
): T[] {
  return repairFirst(startOrder(pinnedFirst(cards, pins, held, idOf)), repairs, idOf);
}

/** The first card of an ordered draft list that `skip` does not drop: the next spec review. */
export function nextReview<T>(ordered: readonly T[], skip: (card: T) => boolean): T | undefined {
  return ordered.find((c) => !skip(c));
}

/**
 * True when an unreviewed `draft` holds `card` back: both are of the same milestone and the
 * draft has the higher priority (urgent first, no priority last).
 */
export function holdsBack(
  draft: Pick<TrackerCard, "priority" | "milestone">,
  card: Pick<TrackerCard, "priority" | "milestone">,
): boolean {
  return (
    draft.milestone === card.milestone &&
    draft.priority !== card.priority &&
    rankOf(draft.priority) < rankOf(card.priority)
  );
}
