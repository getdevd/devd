/**
 * The TL wake's candidate list as it was before it read the tracker once per call: four
 * card-list reads and a card read per stopped blocked card. Tests compare the current
 * `candidates` with it on the same tracker and store.
 */
import { LinearId } from "../../src/core/ids.ts";
import type { SessionRow } from "../../src/core/store.ts";
import type { SlotCtx } from "../../src/tick/finish.ts";
import { hasEngineer } from "../../src/tick/finish.ts";
import { activeParks } from "../../src/tick/park.ts";
import { type Stopped, selectGroomCards, stoppedCards } from "../../src/tick/tl-wake.ts";
import {
  type CardView,
  listBacklog,
  listCards,
  listOpenGraph,
  type OpenConnection,
  RELEASE_TITLE,
  readCard,
} from "../../src/trackers/cards.ts";

type Pick = {
  readonly card: string;
  readonly blocked?: boolean;
  readonly host: string;
  readonly resume: boolean;
  readonly groom?: boolean;
};

/** True when the card's newest Engineer session was stopped by an operator (or the tick). */
function stopHeld(sessions: readonly SessionRow[], card: string): boolean {
  const mine = sessions.filter((r) => r.role === "engineer" && r.name === `eng:${card}`);
  const newest = mine.reduce<SessionRow | null>(
    (a, r) => (a === null || r.started_at >= a.started_at ? r : a),
    null,
  );
  return newest?.stop_actor != null;
}

/** True when the card's newest Engineer session ended as blocked. */
function blockedNewest(sessions: readonly SessionRow[], card: string): boolean {
  const mine = sessions.filter((r) => r.role === "engineer" && r.name === `eng:${card}`);
  const newest = mine.reduce<SessionRow | null>(
    (a, r) => (a === null || r.started_at >= a.started_at ? r : a),
    null,
  );
  return newest?.exit_reason === "blocked";
}

/**
 * The cards that may be named. A blocked card stays only when its structured dependencies
 * are all Done; a block with no dependency, or an open one, is dropped.
 */
async function actionable(open: OpenConnection, list: readonly Stopped[]): Promise<Stopped[]> {
  const out: Stopped[] = [];
  for (const s of list) if (s.blocked === undefined || (await unblocked(open, s.card))) out.push(s);
  return out;
}

/**
 * True when the card has a structured dependency in the tracker and every one is Done. The free
 * text of the block reason is never read: with no dependency the card stays blocked.
 */
async function unblocked(open: OpenConnection, card: string): Promise<boolean> {
  const id = LinearId.safeParse(card);
  const read = id.success ? await readCard(open, id.data) : null;
  if (read === null || !read.ok) return false;
  const { blockedBy, blockersComplete } = read.value;
  return blockersComplete && blockedBy.length > 0 && blockedBy.every((b) => b.done);
}

export async function referenceCandidates(
  ctx: SlotCtx,
  open: OpenConnection,
  free: readonly string[],
  _project = "",
): Promise<Pick[] | null> {
  const cache = { store: ctx.store, clock: ctx.life.clock };
  const all = await listCards(cache, open, false);
  if (!all.ok) return null;
  const ready = await listCards(cache, open, true);
  if (!ready.ok) return null;
  const states = open.connection.states;
  const inState = (name: string) => all.value.filter((c) => c.state === name).map((c) => c.id);
  const resumes: Pick[] = [
    ...(await actionable(open, stoppedCards(ctx, inState(states.in_review)))),
    ...(await actionable(open, stoppedCards(ctx, inState(states.in_progress)))),
  ]
    .filter((s) => free.includes(s.host))
    .map((s) => ({ card: s.card, host: s.host, resume: true, blocked: s.blocked !== undefined }));
  // Blocked cards with a met unblock condition come before In Review and In Progress.
  resumes.sort((a, b) => Number(b.blocked) - Number(a.blocked));
  const parked = activeParks(ctx.store, open.devdProject);
  const graph = await listOpenGraph(ctx.store, open);
  if (!graph.ok) return null;
  // A card with an open dependency waits for it; a card an operator stopped is never named.
  const waiting = new Set<string>(
    graph.value.nodes.filter((n) => n.blockers.length > 0 || !n.complete).map((n) => n.id),
  );
  const sessions = ctx.store.listSessions();
  const asking = ctx.store.cardsWithOpenAsk();
  const fit = (card: string): boolean =>
    !parked.has(card) && !waiting.has(card) && !stopHeld(sessions, card) && !asking.has(card);
  // A fresh card whose newest session ended blocked needs its structured dependency Done.
  const freshOk = async (card: string): Promise<boolean> =>
    fit(card) && (!blockedNewest(sessions, card) || (await unblocked(open, card)));
  const picks: Pick[] = [...resumes];
  // An unblocked blocked card goes first, whatever its state; the sort keeps the rest in order.
  const done = (): Pick[] =>
    picks.filter((p) => fit(p.card)).sort((a, b) => Number(b.blocked) - Number(a.blocked));
  const first = free[0];
  if (first === undefined) return done();
  // A release card is named before the other ready cards.
  const readyFirst = [...ready.value].sort(
    (a, b) => Number(RELEASE_TITLE.test(b.title)) - Number(RELEASE_TITLE.test(a.title)),
  );
  for (const c of readyFirst)
    if (!hasEngineer(ctx, c.id) && (await freshOk(c.id)))
      picks.push({
        card: c.id,
        host: first,
        resume: false,
        blocked: blockedNewest(sessions, c.id),
      });
  const backlog = await listBacklog(cache, open);
  if (!backlog.ok) return done();
  const fitBacklog: CardView[] = [];
  for (const c of backlog.value) if (await freshOk(c.id)) fitBacklog.push(c);
  const needsReview = (c: CardView): boolean => {
    const reviews = ctx.store.specReviewsForCard(c.id);
    return reviews[reviews.length - 1]?.verdict !== "PASS";
  };
  // Actionable blocked cards sit outside the groom cap; the rest fill the room that is left.
  const unblockedFirst = fitBacklog.filter((c) => blockedNewest(sessions, c.id) && needsReview(c));
  const rest = fitBacklog.filter((c) => !unblockedFirst.includes(c));
  const groomCards = [
    ...unblockedFirst,
    ...selectGroomCards(rest, ready.value.length, needsReview),
  ];
  for (const c of groomCards)
    picks.push({
      card: c.id,
      host: first,
      resume: false,
      groom: true,
      blocked: blockedNewest(sessions, c.id),
    });
  return done();
}
