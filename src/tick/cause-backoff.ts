import type { EventRow, Store } from "../core/store.ts";

/**
 * Backoff for a start that is refused for the same cause again and again (a disabled worker,
 * an absent deployment). The first refusal opens an episode and is reported once. Each later
 * check of the same cause waits twice as long as the one before, up to the cap. A start that
 * works, or a different cause, ends the episode; a refusal after that opens a fresh one.
 */

const BASE_MS = 60_000;
const CAP_MS = 60 * 60_000;

export type Episode = {
  /** The id of the first check event of the episode; it names the episode in a report key. */
  readonly id: number;
  readonly cause: string;
  readonly checks: number;
  readonly lastAt: number;
  /** What the placement reads, when the latest check ran. */
  readonly seen: string;
};

/** The open episode of the card, or null: the newest check, unless a clear names its episode. */
export function openEpisode(store: Store, card: string): Episode | null {
  const events = store.eventsOfKind("tick.cause-check", "tick.cause-clear");
  let open: Episode | null = null;
  for (const e of events) {
    if (e.data.card !== card) continue;
    if (e.kind === "tick.cause-clear") {
      open = null;
      continue;
    }
    open = fromCheck(e, open);
  }
  return open;
}

function fromCheck(e: EventRow, prev: Episode | null): Episode {
  const cause = String(e.data.cause);
  const at = typeof e.data.at === "number" ? e.data.at : e.at;
  const seen = String(e.data.seen ?? "");
  return prev !== null && prev.cause === cause
    ? { ...prev, checks: prev.checks + 1, lastAt: at, seen }
    : { id: e.id, cause, checks: 1, lastAt: at, seen };
}

/** The wait after the episode's latest check: doubles with each check, capped. */
const waitAfter = (checks: number): number =>
  Math.min(CAP_MS, BASE_MS * 2 ** Math.max(0, checks - 1));

/**
 * True when the card's open episode says the next check is not due yet. A change in what the
 * placement reads (`seen`) ends the wait at once: the next pass checks again.
 */
export function backedOff(store: Store, card: string, now: number, seen: string): boolean {
  const ep = openEpisode(store, card);
  return ep !== null && ep.seen === seen && now - ep.lastAt < waitAfter(ep.checks);
}

/** Records a refused check. Returns the episode and whether this check opened it. */
export function recordCheck(
  store: Store,
  card: string,
  cause: string,
  now: number,
  seen: string,
): { episode: Episode; opened: boolean } {
  const before = openEpisode(store, card);
  if (before !== null && before.cause !== cause) store.appendEvent("tick.cause-clear", { card });
  const id = store.appendEvent("tick.cause-check", { card, cause, at: now, seen });
  const episode = openEpisode(store, card);
  if (episode === null) throw new Error("cause episode missing after its check");
  void id;
  return { episode, opened: episode.checks === 1 };
}

/** Ends the card's open episode, if any. The cause is gone: a new refusal is a new report. */
export function clearCause(store: Store, card: string): void {
  if (openEpisode(store, card) !== null) store.appendEvent("tick.cause-clear", { card });
}
