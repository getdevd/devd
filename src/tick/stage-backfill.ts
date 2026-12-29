import { namespaceOf } from "../core/card-namespaces.ts";
import type { Clock } from "../core/clock.ts";
import type { Config } from "../core/config.ts";
import { isUnresolvedKey, parseCardKey, trackerIdOf, trackerIdSafe } from "../core/ids.ts";
import type { Logger } from "../core/log.ts";
import type { Store } from "../core/store.ts";
import {
  buildConnection,
  describeCardError,
  type OpenConnection,
  observedOf,
  readCard,
} from "../trackers/cards.ts";
import { connectionOfCard } from "../trackers/stage.ts";
import type { TrackerFactory, TrackerState } from "../trackers/tracker.ts";

/** The event of one backfill pass. The newest one with `done: true` ends the step for good. */
const BACKFILL_EVENT = "tick.stage-backfill";
/** The most single-card tracker reads one pass makes. */
const BACKFILL_PER_PASS = 50;
/** An observation older than this does not count: the card is read again. */
const OBSERVED_FRESH_MS = 30 * 24 * 60 * 60 * 1000;
/** A failed card goes behind the cards never tried for this long. */
const FAILED_MEMORY_MS = 24 * 60 * 60 * 1000;
/** No read starts after the pass has run this long. */
const PASS_MS = 20_000;

export type BackfillDeps = {
  readonly store: Store;
  readonly clock: Clock;
  readonly logger?: Logger | undefined;
  readonly config: Config;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The tracker of the single-card reads; it is not the pass's counted one. */
  readonly factory: TrackerFactory;
};

export type BackfillResult = {
  /** Cards that were eligible when the pass began. */
  readonly eligible: number;
  readonly read: number;
  readonly changed: number;
  readonly failed: number;
  /** True when no eligible card is left. */
  readonly done: boolean;
};

const OPEN = new Set(["todo", "in_progress", "in_review"]);

/**
 * The connection of a card. A card that was never moved or cached lately (an old one) has no
 * record of it, so the key's namespace names it: the first connection, by name, of that workspace.
 */
function backfillConnection(store: Store, config: Config, card: string): string | null {
  const known = connectionOfCard(store, card);
  if (known !== null) return known;
  const namespace = parseCardKey(card)?.namespace;
  if (namespace === undefined) return null;
  return (
    Object.keys(config.connections ?? {})
      .sort()
      .find((name) => namespaceOf(config, name) === namespace) ?? null
  );
}

/**
 * The cards the backfill reads: an open stored stage and no tracker observation younger than 30
 * days. Never-tried cards come first, oldest observation first; a card that failed lately, last.
 */
function cardsToBackfill(
  store: Store,
  config: Config,
  now: number,
): { card: string; connection: string | null }[] {
  const failedAt = new Map<string, number>();
  for (const e of store.eventsOfKind({ since: now - FAILED_MEMORY_MS }, BACKFILL_EVENT)) {
    const failed = Array.isArray(e.data.failed) ? e.data.failed : [];
    for (const card of failed) if (typeof card === "string") failedAt.set(card, e.at);
  }
  return (
    store
      .listCardStages()
      // An unresolved key is history only: no tracker holds the card, so no read can ever succeed.
      .filter((s) => OPEN.has(s.stage) && !isUnresolvedKey(s.card))
      .flatMap((s) => {
        const at = store.cardTrackerRow(s.card)?.observed_at ?? 0;
        if (at >= now - OBSERVED_FRESH_MS) return [];
        return [{ card: s.card, at, failedAt: failedAt.get(s.card) ?? 0 }];
      })
      .sort((a, b) => a.failedAt - b.failedAt || a.at - b.at || a.card.localeCompare(b.card))
      .map(({ card }) => ({ card, connection: backfillConnection(store, config, card) }))
  );
}

/** The one-time step: true once an earlier pass reported done. */
function backfillDone(store: Store): boolean {
  return store.newestEventOfKind(BACKFILL_EVENT)?.data.done === true;
}

type OneRead =
  | { readonly ok: true; readonly open: OpenConnection; readonly state: TrackerState }
  | { readonly ok: false; readonly why: string };

/** Reads one card from the tracker of its connection; the text of what went wrong otherwise. */
async function readOne(
  deps: BackfillDeps,
  opened: Map<string, ReturnType<typeof buildConnection>>,
  card: string,
  connection: string | null,
): Promise<OneRead> {
  if (!trackerIdSafe(card).success) return { ok: false, why: "the key names no tracker card" };
  const configured = connection === null ? undefined : deps.config.connections?.[connection];
  if (connection === null || configured === undefined)
    return { ok: false, why: `no connection for it in the config (${connection ?? "none found"})` };
  if (!opened.has(connection))
    opened.set(
      connection,
      buildConnection(
        deps.config,
        { name: connection, connection: configured },
        deps.env,
        deps.factory,
      ),
    );
  const open = opened.get(connection);
  if (open === undefined || !open.ok)
    return { ok: false, why: open === undefined ? "no connection" : describeCardError(open.error) };
  try {
    const seen = await readCard(open.value, trackerIdOf(card));
    return seen.ok
      ? { ok: true, open: open.value, state: seen.value.state }
      : { ok: false, why: describeCardError(seen.error) };
  } catch (e) {
    return { ok: false, why: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Reads each eligible card once from the tracker, 50 a pass, and stores what the tracker shows:
 * the observation always, and for a card that is Done or Canceled there, that stage too (cause
 * `backfill`). It sends no tracker write. A read that fails leaves its card eligible for a later
 * pass. Reports done in an event when no eligible card is left; null when it reported before.
 */
export async function backfillStages(
  deps: BackfillDeps,
  limit = BACKFILL_PER_PASS,
): Promise<BackfillResult | null> {
  const { store, clock } = deps;
  if (backfillDone(store)) return null;
  const started = clock.now();
  const todo = cardsToBackfill(store, deps.config, started);
  // The first pass records who was eligible, so a later check judges that fixed set.
  const first = store.newestEventOfKind(BACKFILL_EVENT) === null;
  const opened = new Map<string, ReturnType<typeof buildConnection>>();
  const read: string[] = [];
  const changed: string[] = [];
  const failed: string[] = [];
  for (const { card, connection } of todo.slice(0, limit)) {
    if (clock.now() - started > PASS_MS) break;
    const got = await readOne(deps, opened, card, connection);
    if (!got.ok) {
      failed.push(card);
      deps.logger?.log({
        kind: "message",
        level: "warn",
        text: `stage backfill: could not read ${card}: ${got.why}`,
      });
      continue;
    }
    read.push(card);
    if (store.backfillCardStage(card, observedOf(got.open, got.state)).changed) changed.push(card);
  }
  const left = cardsToBackfill(store, deps.config, clock.now()).length;
  const done = left === 0;
  if (todo.length > 0 || done)
    store.appendEvent(BACKFILL_EVENT, {
      eligible: todo.length,
      ...(first ? { cohort: todo.map((t) => t.card) } : {}),
      read,
      changed,
      failed,
      left,
      done,
    });
  return {
    eligible: todo.length,
    read: read.length,
    changed: changed.length,
    failed: failed.length,
    done,
  };
}
