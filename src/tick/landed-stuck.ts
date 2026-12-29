import type { CardStage } from "../core/card-stage.ts";
import { type Config, closedStatesOf } from "../core/config.ts";
import { closeoutsFold } from "../core/folds/closeouts.ts";
import type { Store } from "../core/store.ts";
import { currentVerificationVerdict } from "../pmv/members.ts";
import { openConnection, rememberRead } from "../trackers/cards.ts";
import type { TrackerCard } from "../trackers/tracker.ts";
import { TickDeferred } from "./calls.ts";
import { closeoutsOf, connectionOf, noteCardFound, readLandedCard } from "./finish.ts";
import { focusHeld } from "./focus-held.ts";
import { landedNoVerifierLine } from "./lines.ts";
import { waitingVerifierCards } from "./open-wait.ts";
import { type FlagWritten, recordFlag, type TickCtx } from "./pass.ts";

const MINUTE_MS = 60_000;

/**
 * True when the newest landing of the card has a stored verdict of any kind that no later
 * `verify.reopened` voids. A verdict is never followed by this notice: a FAIL goes to the
 * Engineer and a CANNOT_JUDGE has its own blocker.
 */
function judged(store: Store, card: string): boolean {
  const commit = store.newestLandingLenient(card)?.commit;
  return commit != null && currentVerificationVerdict(store, card, commit) !== null;
}

/** The minutes a landed card may stand with no live session and no Done mark before it is flagged. */
const LANDED_NO_VERIFIER_MINUTES = 30;

/**
 * The cards of a connection that landed `LANDED_NO_VERIFIER_MINUTES` ago or more with no live session,
 * no verifier held by a wait and no `card.done` after the landing. `landing` is the id of the newest landing.
 */
function unverifiedLandings(ctx: TickCtx, connection: string): { card: string; landing: number }[] {
  const now = ctx.life.clock.now();
  const live = new Set(ctx.store.liveSessions().map((s) => s.card_id));
  const waiting = waitingVerifierCards(ctx);
  const found: { card: string; landing: number }[] = [];
  for (const { card, landed } of closeoutsOf(ctx.store.fold(closeoutsFold), connection)) {
    if (landed === undefined) continue;
    if (now - landed.at < LANDED_NO_VERIFIER_MINUTES * MINUTE_MS) continue;
    if (live.has(card) || waiting.has(card) || ctx.store.hasCardDone(card)) continue;
    if (judged(ctx.store, card)) continue;
    found.push({ card, landing: landed.id });
  }
  return found;
}

/**
 * Rule: flags each unverified landing of the project once. The key holds the id of the
 * landing, so a new landing of the same card flags again.
 */
export async function landedNoVerifier(
  ctx: TickCtx,
  project: string,
  flags: FlagWritten[],
): Promise<void> {
  const connection = ctx.config.projects?.[project]?.connection;
  if (connection === undefined) return;
  const landings = unverifiedLandings(ctx, connection);
  if (landings.length === 0) return;
  const closed = await closedCards(ctx, project, connection);
  // A card the focus rule holds gets no verifier: a notice that none runs is noise.
  const open = connectionOf(ctx, project);
  const held = open === null ? new Set<string>() : await focusHeld(open);
  for (const { card, landing } of landings) {
    if (held.has(card)) continue;
    if (await settledInTracker(ctx, project, card, closed)) continue;
    const flag = recordFlag(ctx, project, {
      card,
      key: landingKey(landing),
      text: landedNoVerifierLine(card, LANDED_NO_VERIFIER_MINUTES),
    });
    if (flag !== null) flags.push(flag);
  }
}

/**
 * The cards the tracker shows in a closed state (Done or Canceled), from one list read of
 * those states for the whole pass. A closed card is then settled with no card read, and a
 * card reopened since its landing is not in the list, so it is read and flagged at once.
 * A failed read gives no card: each is read on its own.
 */
async function closedCards(
  ctx: TickCtx,
  project: string,
  connection: string,
): Promise<Map<string, TrackerCard>> {
  const open = openConnection(ctx.config, project, ctx.env, ctx.tracker);
  if (!open.ok) return new Map();
  try {
    const states = await open.value.tracker.states();
    if (!states.ok) return new Map();
    const closed = closedStatesOf(ctx.config);
    const ids = states.value.filter((st) => closed(connection, st.name)).map((st) => st.id);
    if (ids.length === 0) return new Map();
    const cards = await open.value.tracker.cardsInStates(ids);
    return cards.ok ? new Map(cards.value.map((c) => [c.id, c])) : new Map();
  } catch (e) {
    if (e instanceof TickDeferred) throw e;
    return new Map();
  }
}

/**
 * True when the tracker does not know the card, or the card's own stage is done, canceled or in
 * review. A tracker read of the card is stored beside it (the person's cancel is taken at the read), so a card that left the open
 * list is seen. A failed read leaves the stage as it is.
 */
async function settledInTracker(
  ctx: TickCtx,
  project: string,
  card: string,
  closed: ReadonlyMap<string, TrackerCard>,
): Promise<boolean> {
  const open = openConnection(ctx.config, project, ctx.env, ctx.tracker);
  const listed = closed.get(card);
  if (listed !== undefined && open.ok) {
    rememberRead({ store: ctx.store, clock: ctx.life.clock }, open.value, listed);
    noteCardFound(ctx, card);
  } else if (open.ok) {
    // A card the tracker does not know, such as a proof fixture, needs no verifier.
    if ((await readLandedCard(ctx, project, card)) === "missing") return true;
  }
  return stageSettled(ctx.store.cardStage(card));
}

/** True for a stage that needs no Engineer: the card is done, canceled or in review. */
const stageSettled = (stage: CardStage): boolean =>
  stage === "done" || stage === "canceled" || stage === "in_review";

/** The key of the flag of one landing. */
const landingKey = (landing: number): string => `landed-no-verifier:${landing}`;

/**
 * The cards whose newest landing was flagged and still has no live session and no Done mark,
 * for the owner digest. It reads the flags the rule wrote, so it holds the rule's own judgment.
 */
export function flaggedLandings(
  store: Store,
  _config: Pick<Config, "connections">,
  connections: readonly string[],
): string[] {
  const settled = (_connection: string, card: string): boolean =>
    stageSettled(store.cardStage(card));
  const live = new Set(store.liveSessions().map((s) => s.card_id));
  const cards = new Set<string>();
  for (const connection of connections)
    for (const { card, landed } of closeoutsOf(store.fold(closeoutsFold), connection)) {
      if (landed === undefined || live.has(card) || store.hasCardDone(card)) continue;
      if (judged(store, card) || settled(connection, card)) continue;
      if (store.eventsWithKey("tick.flag", landingKey(landed.id)).length > 0) cards.add(card);
    }
  return [...cards];
}
