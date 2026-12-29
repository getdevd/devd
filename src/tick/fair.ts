import { recordError, type TickCtx } from "./pass.ts";

/** What the last pass left: the cards it did not read, and the stages that were refused. */
export function lastDeferred(store: TickCtx["store"]): {
  readonly cards: ReadonlySet<string>;
  readonly lanes: ReadonlySet<string>;
} {
  const data = store.newestEventOfKind("tick.deferred")?.data;
  const names = (v: unknown): Set<string> =>
    new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  return { cards: names(data?.cards), lanes: names(data?.lanes) };
}

/**
 * Puts the cards the last pass could not read first, in their old order, so that every card
 * is read within a few passes. Without it the same first cards use the 6 reads each pass.
 */
export function deferredFirst<T>(
  ctx: Pick<TickCtx, "store">,
  items: readonly T[],
  cardOf: (item: T) => string | null,
): T[] {
  // The stored cards keep the order the last pass left them in, so the one that waited
  // longest is first and a long run of passes serves every card.
  const waiting = [...lastDeferred(ctx.store).cards];
  const rank = (item: T): number => {
    const card = cardOf(item);
    const at = card === null ? -1 : waiting.indexOf(card);
    return at < 0 ? waiting.length : at;
  };
  return items
    .map((item, i) => ({ item, i }))
    .sort((a, b) => rank(a.item) - rank(b.item) || a.i - b.i)
    .map((x) => x.item);
}

/**
 * Stores what this pass left unread, for the next pass. An empty record is written once after
 * a non-empty one, so old cards do not keep their place. A failed write is a `record` error.
 */
export function saveDeferred(
  ctx: Pick<TickCtx, "failed" | "tally" | "store">,
  calls: NonNullable<TickCtx["calls"]>,
): void {
  try {
    const before = lastDeferred(ctx.store);
    if (calls.deferred.length === 0 && before.cards.size === 0) return;
    ctx.store.appendEvent("tick.deferred", {
      cards: [...calls.deferred],
      lanes: [...calls.deferredLanes],
    });
  } catch (e) {
    recordError(ctx, "", null, "record", e);
  }
}

/** Names the stage whose card reads follow, so a refused stage is kept a read next pass. */
export function inLane(ctx: Pick<TickCtx, "calls">, lane: string): void {
  if (ctx.calls !== undefined) ctx.calls.lane = lane;
}
