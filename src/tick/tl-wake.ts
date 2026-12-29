import { createHash } from "node:crypto";
import { wakePointer } from "../cli/pane-typing.ts";
import { alarmHolds, alarmState, clearAlarm, sendAlarm } from "../core/alarm.ts";
import { storedCardGaps } from "../core/card-gaps.ts";
import { HQ_MACHINE, startWithoutTl } from "../core/config.ts";
import { sessionExitsFold } from "../core/folds/session-exits.ts";
import { type TlWakesState, tlWakesFold, WAKE_PREFIX } from "../core/folds/tl-wakes.ts";
import { CardId, cardRef, engineerName, storedKey, trackerId } from "../core/ids.ts";
import { issueListed } from "../core/issue-allowlist.ts";
import { missingRepoKeys, projectRepositories } from "../core/repositories.ts";
import { evidenceBinding, projectEvidence } from "../core/spec-evidence.ts";
import type { EventRow, SessionRow, Store } from "../core/store.ts";
import { type LifecycleDeps, projectStopHolds } from "../sessions/lifecycle.ts";
import { leftForLimitOf } from "../sessions/limit-quiet.ts";
import { placeEngineer, takesEngineers } from "../sessions/place.ts";
import { ownedBy } from "../sessions/target.ts";
import { waitRunning } from "../sessions/wait-lock.ts";
import { WAKE_AFTER_S } from "../sessions/wake.ts";
import {
  blockerMet,
  type CardView,
  keyIn,
  listBacklog,
  listCards,
  type OpenCards,
  type OpenConnection,
  RELEASE_TITLE,
  readOpenCards,
  repairCardsOf,
} from "../trackers/cards.ts";
import { holdsBack, nextReview } from "../trackers/rank.ts";
import type { TrackerCardDetail } from "../trackers/tracker.ts";
import { cardsWithBlocker } from "./blocker.ts";
import { TickDeferred } from "./calls.ts";
import { dueMail } from "./due-mail.ts";
import { inLane } from "./fair.ts";
import {
  approvedCards,
  connectionOf,
  currentSpecPassed,
  hasEngineer,
  membershipProject,
  pickReason,
  readBoxes,
  type SlotCtx,
  schedulingCard,
  schedulingMembers,
  workerRoom,
} from "./finish.ts";
import { exitedFor, groomOpen } from "./groom-state.ts";
import { isParked, ownerNeedsOf, parkLine, parkOf } from "./park.ts";
import { recordError, type TlWakeRead } from "./pass.ts";
import { answeredPairs, pairKey, recordSent, type WakeKind } from "./wake-ack.ts";

type Row = Record<string, unknown>;

/** A TL row idle this long (s) is woken. */
const TL_IDLE_S = 60;
/** A wake key is not sent again for this long (ms). */
const SUPPRESS_MS = 15 * 60_000;
/** Backlog wakes per project in any 60 minutes when the config does not say. */
const DEFAULT_GROOM_WAKES_PER_HOUR = 2;
const HOUR_MS = 60 * 60_000;

/** The Backlog wakes of the project in the last hour whose tell did not fail. */
export function groomWakesInHour(wakes: TlWakesState, project: string, now: number): number {
  const start = `${project}:`;
  let n = 0;
  for (const [key, acts] of wakes.acts) {
    if (!key.startsWith(start)) continue;
    for (const [, at, groom] of acts) if (groom && now - at < HOUR_MS) n++;
  }
  return n;
}

const timeOf = (e: EventRow): number => (typeof e.data.at === "number" ? e.data.at : e.at);

/**
 * True when the newest act whose key starts with `key` is less than 15 minutes old and no `tlwake.failed`
 * event of a key with that start comes after it. Events are compared in store order, never by time.
 * `key` starts with `tlwake:`, as every wake key does.
 */
export function wakeSuppressed(wakes: TlWakesState, key: string, now: number): boolean {
  if (!key.startsWith(WAKE_PREFIX)) return false;
  const start = key.slice(WAKE_PREFIX.length);
  let actId = 0;
  let actAt = 0;
  let failed = 0;
  for (const [k, [id, at, failedAfter]] of wakes.last) {
    if (!k.startsWith(start)) continue;
    if (id > actId) [actId, actAt] = [id, at];
    failed = Math.max(failed, failedAfter);
  }
  return actId > 0 && failed < actId && now - actAt < SUPPRESS_MS;
}

/** A stopped card and the machine its newest Engineer session ran on. */
export type Stopped = {
  readonly card: string;
  readonly host: string;
  readonly at: number;
  /** True when the card's newest ended session stopped as blocked. */
  readonly blocked?: true;
};

/** True when the card's newest Engineer session was stopped by an operator (or the tick). */
function stopHeld(sessions: readonly SessionRow[], card: string): boolean {
  const mine = sessions.filter(
    (r) => r.role === "engineer" && r.name === engineerName(storedKey(card)),
  );
  const newest = mine.reduce<SessionRow | null>(
    (a, r) => (a === null || r.started_at >= a.started_at ? r : a),
    null,
  );
  return newest?.stop_actor != null;
}

/** True when the card's newest Engineer session ended as blocked. */
function blockedNewest(sessions: readonly SessionRow[], card: string): boolean {
  const mine = sessions.filter(
    (r) => r.role === "engineer" && r.name === engineerName(storedKey(card)),
  );
  const newest = mine.reduce<SessionRow | null>(
    (a, r) => (a === null || r.started_at >= a.started_at ? r : a),
    null,
  );
  return newest?.exit_reason === "blocked";
}

/** `{ blocked: true }` when the session ended as blocked, else nothing. */
function blockOf(session: SessionRow): { blocked: true } | undefined {
  return session.exit_reason === "blocked" ? { blocked: true } : undefined;
}

/**
 * True for a landing receipt that no later session has reopened. A receipt with no
 * merge time is a ship still in flight, so the card stays out. With a merge time, a session
 * that started after it is a reopen.
 */
function staleLanding(store: Store, session: SessionRow): boolean {
  const id = CardId.parse(session.card_id ?? "");
  if (store.landingCommit(id) === null) return false;
  const merged = store.getCard(id)?.merge_time ?? null;
  if (merged === null) return true;
  // The newest landing's time, not the first one's: a session between two landings is settled.
  return session.started_at <= (store.newestLandingAt(id) ?? merged);
}

/**
 * The cards of one state with no running Engineer and a known host, the card that stopped
 * last first. The stop time is the time of the session's `session.exit` event; a card with
 * no such time is not a candidate. A card whose newest session was stopped by any actor is held, not listed. A card whose project TL was stopped is held. A card with a landing is not listed. Ties keep the tracker's list order.
 */
export function stoppedCards(
  ctx: { readonly store: Store },
  ids: readonly string[],
  project?: string,
): Stopped[] {
  const sessions = ctx.store.listSessions();
  const rowIds = ctx.store.sessionRowIds();
  const exits = ctx.store.fold(sessionExitsFold).timeBySession;
  const found: Stopped[] = [];
  // An open ask to the owner or the EM about the card holds it until the ask is answered.
  const asking = ctx.store.cardsWithOpenAsk();
  for (const card of ids.filter((id) => !asking.has(id))) {
    const mine = sessions.filter(
      (r) => r.role === "engineer" && r.name === engineerName(storedKey(card)),
    );
    if (mine.some((r) => r.status !== "gone")) continue;
    const idOf = (r: { session_id: string }) => rowIds.get(r.session_id) ?? 0;
    const byAge = [...mine].sort((x, y) => y.started_at - x.started_at || idOf(y) - idOf(x));
    // An operator stop (or the tick's own) is a hold: only a null actor may be resumed.
    if (byAge[0]?.stop_actor != null) continue;
    const newest = byAge.find((r) => exits.has(r.session_id));
    const at = newest === undefined ? undefined : exits.get(newest.session_id);
    const expectedProject = project ?? newest?.project;
    if (newest === undefined || at === undefined || newest.project !== expectedProject) continue;
    // Resume refuses a session whose project TL was stopped, so the wake does not name it.
    if (projectStopHolds(newest, ctx.store)) continue;
    // A landed card needs no new Engineer: only its check remains. A session that started
    // after the landing is a reopen, so the card stays eligible.
    if (staleLanding(ctx.store, newest)) continue;
    found.push({ card, host: newest.machine, at, ...blockOf(newest) });
  }
  return found
    .map((f, i) => ({ f, i }))
    .sort((x, y) => y.f.at - x.f.at || x.i - y.i)
    .map(({ f }) => f);
}

/** The tracker reads of one `candidates` call, for the wake's read record. */
export type WakeReads = {
  /** `states` and `cardsInStates` calls. */
  base: number;
  /** The tracker projects whose milestones were read. */
  milestoneProjects: string[];
  /** The fit picks dropped because the current TL session acked a wake of that card and kind. */
  answered?: { card: string; kind: WakeKind }[];
  /** The picks as they were before the answered drop, for the wake's read record. */
  withoutAnswered?: Pick[];
};

/**
 * The fit cards of one wake before the answered drop: picks outside the groom cap, then the
 * groom picks in order and the ready count that sets the cap.
 */
type WakePlan = {
  readonly fixed: Pick[];
  readonly groom: Pick[];
  readonly readyCount: number;
  /** True when `rank.keys` orders the fixed picks: no blocked-first reorder follows. */
  readonly ranked?: boolean;
};

/**
 * The picks of a plan with the answered drop applied, best first. The drop comes before the
 * cap, so the cap fills with the next cards. Sets the answered pairs, from the lists before the
 * cap, and the capped list with no drop on `reads`.
 */
function resolvePlan(plan: WakePlan, acked: ReadonlySet<string>, reads: WakeReads): Pick[] {
  const isAcked = (p: Pick): boolean => acked.has(pairKey(p.card, pickKind(p)));
  const ordered = (list: readonly Pick[]): Pick[] =>
    plan.ranked === true
      ? [...list]
      : [...list].sort((a, b) => Number(b.blocked) - Number(a.blocked));
  const capped = (list: readonly Pick[]): Pick[] =>
    selectGroomCards(list, plan.readyCount, () => true);
  reads.withoutAnswered = ordered([...plan.fixed, ...capped(plan.groom)]);
  reads.answered = ordered([...plan.fixed, ...plan.groom])
    .filter(isAcked)
    .map((p) => ({ card: p.card, kind: pickKind(p) }));
  const keep = (list: readonly Pick[]): Pick[] => list.filter((p) => !isAcked(p));
  return ordered([...keep(plan.fixed), ...capped(keep(plan.groom))]);
}

/** The kind a slot wake records for its pick: the first that holds of blocked, resume, groom. */
function pickKind(p: Pick): WakeKind {
  if (p.blocked === true) return "blocked";
  if (p.resume) return "resume";
  return p.groom === true ? "groom" : "ready";
}

/**
 * The cards that may be named. A blocked card stays only when its structured dependencies
 * are all Done; a block with no dependency, or an open one, is dropped.
 */
function actionable(cards: OpenCards, list: readonly Stopped[]): Stopped[] {
  return list.filter((s) => s.blocked === undefined || unblocked(cards, s.card));
}

/**
 * True when the card has a structured dependency in the tracker and every one is Done. The free
 * text of the block reason is never read: with no dependency the card stays blocked. Every card
 * judged here comes from the open-cards read, so its dependencies come from that read.
 */
function unblocked(cards: OpenCards, card: string): boolean {
  const deps = cards.card(card);
  if (deps === undefined) return false;
  const { blockedBy, blockersComplete } = deps;
  return blockersComplete && blockedBy.length > 0 && blockedBy.every((b) => b.done);
}

type Pick = {
  readonly card: string;
  /** True for a blocked card whose unblock condition is met. */
  readonly blocked?: boolean;
  readonly host: string;
  readonly resume: boolean;
  /** True for a ready or Backlog card that has no passed spec review. */
  readonly groom?: boolean;
  /** The top unreviewed draft, named in the wake text when this pick is another card. */
  readonly review?: string;
};

/** The ready list holds at most this many cards; groom picks fill the rest. */
const GROOM_READY_TARGET = 4;

/** Select eligible cards in the order returned by the tracker, up to the available room. */
export function selectGroomCards<T>(
  backlog: readonly T[],
  readyCount: number,
  needsReview: (card: T) => boolean,
): T[] {
  let room = Math.max(0, GROOM_READY_TARGET - readyCount);
  const selected: T[] = [];
  for (const card of backlog) {
    if (room === 0) break;
    if (needsReview(card)) {
      selected.push(card);
      room--;
    }
  }
  return selected;
}

/**
 * Why a card cannot go to this project's lead: one `repo:` reason per `Repo:` key of its text that
 * the project does not list. Null when every key fits, the project lists no `repos`, or the card
 * cannot be read now.
 */
async function repoGapReason(
  ctx: PlanCtx,
  open: OpenConnection,
  card: string,
  detail?: TrackerCardDetail,
): Promise<string | null> {
  const project = open.devdProject ?? "";
  if (ctx.config.projects?.[project]?.repos === undefined) return null;
  const text = detail ?? (await readDetail(ctx, open, card));
  if (text === null) return null;
  const missing = missingRepoKeys(ctx.config, project, text.description);
  return missing.length === 0
    ? null
    : missing.map((k) => `repo: no repository ${k} in project ${project}`).join("; ");
}

/** The cards whose `Repo:` keys the project holds, in their order. */
async function withRepoFit(
  ctx: PlanCtx,
  open: OpenConnection,
  cards: readonly CardView[],
): Promise<CardView[]> {
  const fit: CardView[] = [];
  for (const c of cards) if ((await repoGapReason(ctx, open, c.id)) === null) fit.push(c);
  return fit;
}

async function readDetail(
  ctx: PlanCtx,
  open: OpenConnection,
  card: string,
): Promise<TrackerCardDetail | null> {
  const read = await schedulingCard(ctx, open, cardRef(card));
  return read.ok ? read.value : null;
}

/** The cards a groom wake may name: unreviewed ready cards, then the Backlog cards that can start. */
async function groomSource(
  unreviewed: readonly CardView[],
  backlog: readonly CardView[],
  freshOk: (card: string) => Promise<boolean>,
): Promise<CardView[]> {
  const out = [...unreviewed];
  for (const c of backlog) if (await freshOk(c.id)) out.push(c);
  return out;
}

/**
 * The cards to name, best first: stopped In Progress cards, stopped In Review cards , then
 * ready cards, then Backlog cards in `listBacklog` order with no passed spec review, at most as many as the ready list lacks to reach 4. A stopped card is a candidate only when its own host has a free slot.
 * Null when the tracker cannot be read.
 */
export async function candidates(
  ctx: SlotCtx,
  open: OpenConnection,
  free: readonly string[],
  project = "",
  reads: WakeReads = { base: 0, milestoneProjects: [] },
): Promise<Pick[] | null> {
  const plan = await wakePlan(ctx, open, free, reads);
  if (plan === null) return null;
  const picks = resolvePlan(plan, ackedPairs(ctx.store, project, ctx.life.clock.now()), reads);
  // A card with an open blocker has an owner and a deadline: the wake does not name it again.
  const held = cardsWithBlocker(ctx.store);
  return picks.filter((p) => !held.has(p.card));
}

/** The pairs the current TL session of the project acked; none when no project is given. */
const ackedPairs = (store: Store, project: string, now: number): Set<string> =>
  project === "" ? new Set<string>() : answeredPairs(store, project, now);

/** The fit candidates of a wake before the answered drop; null when the tracker cannot be read. */
async function wakePlan(
  ctx: PlanCtx,
  open: OpenConnection,
  free: readonly string[],
  reads: WakeReads,
  isParent: (card: string) => Promise<boolean> = async () => false,
): Promise<WakePlan | null> {
  const cache = { store: ctx.store, clock: ctx.life.clock };
  const read = await readOpenCards(cache, open, reads);
  if (!read.ok) return null;
  const cards = read.value;
  const note = () => {
    reads.milestoneProjects = cards.milestoneProjects();
  };
  const ready = await cards.ready();
  note();
  if (!ready.ok) return null;
  const first = free[0];
  if (first === undefined) return { fixed: [], groom: [], readyCount: 0 };
  const states = open.connection.states;
  const scopedProject = membershipProject(ctx, open);
  const parked = {
    has: (card: string): boolean => isParked(ctx.store, card, open.devdProject, ctx.config),
  };
  const stopped = [
    ...actionable(cards, stoppedCards(ctx, cards.inState(states.in_review), scopedProject)),
    ...actionable(cards, stoppedCards(ctx, cards.inState(states.in_progress), scopedProject)),
  ].filter((s) => free.includes(s.host) && !parked.has(s.card));
  const readyCards = ready.value.filter((c) => !parked.has(c.id));
  const backlog = await cards.backlog();
  note();
  const backlogCards = backlog.ok ? backlog.value.filter((c) => !parked.has(c.id)) : [];
  // One membership scan gives deferred cards priority across states without changing pick order.
  const { members: confirmed } = await schedulingMembers(ctx, open, [
    ...stopped.map((session) => ({ id: cardRef(session.card) })),
    ...readyCards,
    ...backlogCards,
  ]);
  const memberIds = new Set<string>(confirmed.map((c) => c.id));
  const members = readyCards.filter((c) => memberIds.has(c.id));
  const backlogMembers = backlogCards.filter((c) => memberIds.has(c.id));
  const resumes: Pick[] = stopped
    .filter((s) => memberIds.has(s.card))
    .map((session) => ({
      card: session.card,
      host: session.host,
      resume: true,
      blocked: session.blocked !== undefined,
    }));
  // Blocked cards with a met unblock condition come before In Review and In Progress.
  resumes.sort((a, b) => Number(b.blocked) - Number(a.blocked));
  // A card with an open dependency waits for it; a card an operator stopped is never named.
  const waiting = new Set<string>(
    cards.graph.filter((n) => n.blockers.length > 0 || !n.complete).map((n) => n.id),
  );
  const sessions = ctx.store.listSessions();
  const asking = ctx.store.cardsWithOpenAsk();
  const fit = (card: string): boolean =>
    !parked.has(card) && !waiting.has(card) && !stopHeld(sessions, card) && !asking.has(card);
  // A fresh card whose newest session ended blocked needs its structured dependency Done.
  const freshOk = async (card: string): Promise<boolean> =>
    fit(card) && (!blockedNewest(sessions, card) || unblocked(cards, card));
  const only = (fixed: readonly Pick[]): WakePlan => ({
    fixed: fixed.filter((p) => fit(p.card)),
    groom: [],
    readyCount: 0,
    ranked: open.rankKeys?.includes("started") === true,
  });
  const picks: Pick[] = [...resumes];
  // A release card is named before the other ready cards.
  const readyFirst = await withRepoFit(
    ctx,
    open,
    [...members].sort(
      (a, b) => Number(RELEASE_TITLE.test(b.title)) - Number(RELEASE_TITLE.test(a.title)),
    ),
  );
  // A ready-state card with no passed spec review cannot start: it is a card to groom.
  const unreviewed: CardView[] = [];
  const passed = await approvedCards(ctx, open, readyFirst);
  for (const c of readyFirst) {
    if (hasEngineer(ctx, c.id) || !(await freshOk(c.id))) continue;
    if (!passed.has(c.id)) {
      unreviewed.push(c);
      continue;
    }
    picks.push({
      card: c.id,
      host: first,
      resume: false,
      blocked: blockedNewest(sessions, c.id),
    });
  }
  await orderPicks(open, cards, picks, startWithoutTl(ctx.config, open.devdProject ?? ""));
  // The repair card of a red main is named before every other pick, whatever the rank keys.
  repairFirstPick(repairCardsOf(ctx.store, open), picks);
  if (!backlog.ok && unreviewed.length === 0) return only(picks);
  const fitBacklog = await withRepoFit(
    ctx,
    open,
    await withoutParents(await groomSource(unreviewed, backlogMembers, freshOk), isParent),
  );
  const unreviewedIds = new Set(unreviewed.map((c) => c.id));
  const passedBacklog = await approvedCards(
    ctx,
    open,
    fitBacklog.filter((c) => !unreviewedIds.has(c.id)),
  );
  const needsReview = (c: CardView): boolean => !passedBacklog.has(c.id);
  const groomPick = (c: CardView): Pick => ({
    card: c.id,
    host: first,
    resume: false,
    groom: true,
    blocked: blockedNewest(sessions, c.id),
  });
  // The next spec review: the top draft of the ranked Backlog with no passed review.
  const backlogIds = new Set(backlogMembers.map((c) => c.id));
  const top = nextReview(fitBacklog, (c) => !backlogIds.has(c.id) || !needsReview(c));
  // A card of lower priority in the same milestone waits for the draft's spec review.
  const drafts = fitBacklog.filter((c) => backlogIds.has(c.id) && needsReview(c));
  const held = (id: string): boolean => {
    const view = members.find((c) => c.id === id);
    return view !== undefined && drafts.some((d) => holdsBack(d, view));
  };
  const named = (p: Pick): Pick =>
    top === undefined || p.card === top.id ? p : { ...p, review: top.id };
  const startable = picks.filter((p) => p.resume || !held(p.card));
  const withheld = startable.length < picks.length;
  // Actionable blocked cards sit outside the groom cap; the rest fill the room that is left.
  const unblockedFirst = fitBacklog.filter((c) => blockedNewest(sessions, c.id) && needsReview(c));
  const rest = fitBacklog.filter((c) => !unblockedFirst.includes(c));
  const readyCount = members.filter((c) => passed.has(c.id)).length;
  // Every eligible card is kept here; the cap is applied after the answered drop.
  const groom = rest.filter(needsReview).map(groomPick);
  // The top draft comes first, and it is named outside the cap when it holds a card back.
  const topFirst = [...groom].sort(
    (a, b) => Number(b.card === top?.id) - Number(a.card === top?.id),
  );
  const fixed = [...startable, ...unblockedFirst.map(groomPick)];
  if (withheld && top !== undefined && !fixed.some((p) => p.card === top.id))
    fixed.push(groomPick(top));
  return {
    ...only(fixed.map(named)),
    groom: topFirst.filter((p) => fit(p.card)).map(named),
    readyCount,
  };
}

/** The repair card of a red main is named before every other pick, whatever the rank keys. */
function repairFirstPick(repairs: ReadonlySet<string>, picks: Pick[]): void {
  if (repairs.size > 0)
    picks.sort((a, b) => Number(!repairs.has(a.card)) - Number(!repairs.has(b.card)));
}

/** With `started` in `rank.keys`, stopped and ready picks share one order, as the scheduler's. */
async function orderPicks(
  open: OpenConnection,
  cards: OpenCards,
  picks: Pick[],
  byScheduler: boolean,
): Promise<void> {
  if (open.rankKeys?.includes("started") !== true && !byScheduler) return;
  const ordered = await cards.order(picks.map((p) => p.card));
  if (!ordered.ok) return;
  const place = new Map(ordered.value.map((id, i) => [id, i]));
  const at = (p: Pick): number => place.get(p.card) ?? Number.MAX_SAFE_INTEGER;
  picks.sort((a, b) => at(a) - at(b));
}

/** The way a TL answers "not this card": a park, which every wake path skips. */
const parkCommand = (card: string): string => `devd card park ${card} --reason "<why>"`;

export function wakeText(pick: Pick): string {
  const { card, host: machine } = pick;
  const or = `, or park it with the reason so the tick stops naming it: ${parkCommand(card)}.`;
  const review =
    pick.review === undefined
      ? ""
      : ` Review ${pick.review} first: it is the top draft without a spec review (devd review spec).`;
  if (pick.resume)
    return `devd tick: ${card} stopped with no Engineer. Its worktree is on ${machine}, which has a free slot. Resume it there${or}${review}`;
  if (pick.groom === true)
    return `devd tick: worker ${machine} has a free slot and ${card} needs grooming: it has no passed spec review. Groom it${or}${review}`;
  return `devd tick: worker ${machine} has a free slot and ${card} is ready with no Engineer. Spawn it${or}${review}`;
}

type WakeRead = {
  readonly plan: WakePlan | null;
  readonly reads: WakeReads;
  readonly started: number;
};

/** What the wake plan reads: the audit has these too, with no slot to fill. */
export type PlanCtx = Omit<
  SlotCtx,
  Exclude<keyof SlotCtx, "config" | "env" | "tracker" | "store" | "calls">
> & { readonly life: { readonly clock: SlotCtx["life"]["clock"] } };

/**
 * The first card the tick would start from the live tracker, null when none can start, and
 * undefined when the tracker cannot be read. The audit asks this, so it names no card the tick
 * would skip.
 */
export async function firstStartable(
  ctx: PlanCtx,
  open: OpenConnection,
): Promise<string | null | undefined> {
  const plan = await wakePlan(ctx, open, ["hq"], { base: 0, milestoneProjects: [] });
  if (plan === null) return undefined;
  return plan.fixed.find((p) => !p.resume && p.groom !== true)?.card ?? null;
}

/** The cards that do not declare a parent. */
async function withoutParents(
  cards: readonly CardView[],
  isParent: (card: string) => Promise<boolean>,
): Promise<CardView[]> {
  const out: CardView[] = [];
  for (const c of cards) if (!(await isParent(c.id))) out.push(c);
  return out;
}

/**
 * True for a card whose body declares a parent. The wake's plan asks this of every groom
 * candidate before it ranks drafts, so a parent never holds a card back or becomes the review
 * hint. An unread card is no parent.
 */
function parentReader(ctx: SlotCtx, open: OpenConnection): (card: string) => Promise<boolean> {
  return async (card) => {
    try {
      const detail = await readDetail(ctx, open, card);
      return detail !== null && declaresParent(detail.description);
    } catch (error) {
      if (error instanceof TickDeferred) return false;
      throw error;
    }
  };
}

/** The candidates of one wake and the tracker reads they took. */
async function readWake(
  ctx: SlotCtx,
  open: OpenConnection,
  free: readonly string[],
): Promise<WakeRead> {
  const reads: WakeReads = { base: 0, milestoneProjects: [] };
  const started = ctx.life.clock.now();
  const previousLane = ctx.calls?.lane ?? "";
  // A deferred wake gets its share next pass even when auto-fill takes earlier reads.
  if (membershipProject(ctx, open) !== undefined) inLane(ctx, "wake-idle-lead");
  try {
    const plan = await wakePlan(ctx, open, free, reads, parentReader(ctx, open));
    return { plan, reads, started };
  } finally {
    inLane(ctx, previousLane);
  }
}

/**
 * The card the wake names, or undefined: the first candidate that no wake in the last 15
 * minutes named and that the groom limit allows. Logs the tracker reads, the picks with why
 * each was passed over, and the card chosen. It awaits nothing, so the caller's append follows
 * the check with no await between, and concurrent calls cannot both pass.
 */
function judgeWake(
  ctx: SlotCtx,
  project: string,
  parkProject: string | undefined,
  read: WakeRead,
  now: number,
): Pick | undefined {
  const { reads, started } = read;
  // An ack, a new TL session or a park set during the tracker reads counts too: the drop and
  // the park check run again here, with no await before the append.
  const fresh =
    read.plan === null ? null : resolvePlan(read.plan, ackedPairs(ctx.store, project, now), reads);
  const picks =
    fresh?.filter(
      (p) =>
        // With `start_without_tl` the tick starts a ready card: the wake does not name it.
        (p.resume || p.groom === true || !startWithoutTl(ctx.config, project)) &&
        !isParked(ctx.store, p.card, parkProject, ctx.config) &&
        issueListed(ctx.config, parkProject, p.card),
    ) ?? null;
  // While the ready-low message holds, the TL has the whole groom list: a slot wake names no
  // other card of it. With the floor at 0 no ready-low message is sent, so none holds.
  const groomHeld =
    read.plan !== null &&
    (ctx.config.tick?.ready_floor ?? DEFAULT_READY_FLOOR) > 0 &&
    readyLowStands(ctx.store, project, read.plan.readyCount);
  const record = (
    judged: TlWakeRead["picks"],
    chosen: string | null,
    without: Pick | undefined = undefined,
  ): void => {
    try {
      ctx.wakeRead?.({
        project,
        base_calls: reads.base,
        milestone_projects: reads.milestoneProjects,
        duration_ms: Math.max(0, now - started),
        picks: judged,
        chosen,
        groom_held: groomHeld,
        answered: reads.answered ?? [],
        chosen_without_answered:
          without === undefined ? null : { card: without.card, kind: pickKind(without) },
      });
    } catch {
      // A log that fails never changes the wake.
    }
  };
  if (picks === null) {
    record([], null);
    return undefined;
  }
  const wakes = ctx.store.fold(tlWakesFold);
  const groomRoom =
    (ctx.config.tick?.groom_wakes_per_hour ?? DEFAULT_GROOM_WAKES_PER_HOUR) >
    groomWakesInHour(wakes, project, now);
  const why = (p: Pick): "suppressed" | "groom-limit" | "groom-held" | null =>
    groomHeld && pickKind(p) === "groom"
      ? "groom-held"
      : p.groom === true && !groomRoom
        ? "groom-limit"
        : wakeSuppressed(wakes, `tlwake:${project}:${p.card}:`, now)
          ? "suppressed"
          : null;
  const judged = picks.map((p) => ({ card: p.card, groom: p.groom === true, excluded: why(p) }));
  const pick = picks.find((_, i) => judged[i]?.excluded === null);
  // The card the wake would name with no answered drop, judged the same way.
  const without = (reads.withoutAnswered ?? picks).find(
    (p) =>
      !isParked(ctx.store, p.card, parkProject, ctx.config) &&
      issueListed(ctx.config, parkProject, p.card) &&
      why(p) === null,
  );
  record(judged, pick?.card ?? null, without);
  return pick;
}

/**
 * Tells the project's TL when a worker machine has a free slot and a card has no Engineer
 * and the TL is idle. A blocked card with its dependency Done comes first, then a stopped In Review
 * card, then a stopped In Progress card, then a ready card, then a Backlog card to groom. A stopped card is named with the machine of its last Engineer;
 * a ready card with the first free machine. One wake per project and pass.
 */
export async function wakeIdleTl(
  ctx: SlotCtx,
  project: string,
  _rows: readonly Row[],
): Promise<void> {
  const tell = ctx.tell;
  if (tell === undefined) return;
  const tl = ctx.store.newestSessionNamed(`tl:${project}`);
  if (
    tl === null ||
    tl.status === "gone" ||
    tl.stopping_since !== null ||
    tl.idle_since === null ||
    ctx.life.clock.now() - tl.idle_since < TL_IDLE_S * 1000 ||
    leftForLimitOf(ctx, tl)
  )
    return;
  await readBoxes(ctx);
  const free = workerRoom(ctx, project).free;
  if (free[0] === undefined) return;
  const open = connectionOf(ctx, project);
  if (open === null) return;
  const read = await readWake(ctx, open, free);
  const now = ctx.life.clock.now();
  const attempt = crypto.randomUUID();
  let chosen = "";
  let pick: Pick | undefined;
  try {
    // One write transaction from the check to the append: no other call or process can pass
    // the same check, or park the card, between them.
    pick = ctx.store.atomicallyNow(() => {
      const p = judgeWake(ctx, project, open.devdProject, read, now);
      if (p === undefined) return undefined;
      chosen = p.card;
      ctx.store.appendEvent("tick.act", {
        key: `tlwake:${project}:${p.card}:${p.host}`,
        attempt,
        card: p.card,
        session: null,
        action: "tlwake",
        at: now,
        ...(p.groom === true ? { groom: true } : {}),
        reason: pickReason(open),
        path: "lead",
        role_action: p.resume ? "resume" : p.groom === true ? "groom" : "start",
      });
      return p;
    });
  } catch (e) {
    recordError(ctx, project, chosen, "record", e);
    return;
  }
  if (pick === undefined) return;
  const { card, host: machine } = pick;
  const key = `tlwake:${project}:${card}:${machine}`;
  ctx.tally.acted++;
  const text = wakeText(pick);
  let error: unknown = null;
  try {
    // No `--urgency`: the next-card wake is the message that matters, so it stays `high`.
    const res = await tell(
      ["tell", `tl:${project}`, text],
      undefined,
      undefined,
      "free-slot-ready-card",
    );
    if (res.exitCode !== 0)
      error = `tell tl:${project} failed (exit ${res.exitCode}): ${(res.stderr || res.stdout).trim()}`;
    else
      sent(ctx, project, { key, attempt, stdout: res.stdout, kind: pickKind(pick), cards: [card] });
  } catch (e) {
    error = e;
  }
  if (error === null) return;
  try {
    ctx.store.appendEvent("tlwake.failed", { key, attempt });
  } catch (e) {
    recordError(ctx, project, card, "record", e);
  }
  recordError(ctx, project, card, "record", error);
}

/** Records the message a wake's tell stored; a failed record is a tick error, never a failed tell. */
function sent(ctx: SlotCtx, project: string, wake: Parameters<typeof recordSent>[1]): void {
  try {
    recordSent(ctx.store, wake);
  } catch (e) {
    recordError(ctx, project, wake.cards[0] ?? "", "record", e);
  }
}

/** What the parent-mail wake needs from the tick context. */
export type ParentWakeCtx = SlotCtx & {
  readonly life: {
    readonly clock: LifecycleDeps["clock"];
    readonly typeInto?: LifecycleDeps["typeInto"];
    readonly waitsDir?: LifecycleDeps["waitsDir"];
  };
};

/**
 * Types the pane pointer into the newest TL row of the project and the newest EM row when the
 * row is live, idle for `TL_IDLE_S`, has no running `inbox --wait`, and has an unacked `ask` or
 * `message` addressed to it. One send per idle episode inside the 15 minute suppression; a failed
 * send is retried on the next pass. The message stays unacked.
 */
export async function wakeParentsWithMail(ctx: ParentWakeCtx, project: string): Promise<void> {
  const { typeInto, waitsDir } = ctx.life;
  if (typeInto === undefined || waitsDir === undefined) return;
  const parents: [string, string][] = [
    ["tl", `tl:${project}`],
    ["em", "em"],
  ];
  for (const [role, name] of parents) {
    const row = ctx.store.newestSessionNamed(name);
    if (row === null || row.idle_since === null) continue;
    await wakeParent(ctx, project, role, row, row.idle_since, typeInto, waitsDir);
  }
}

async function wakeParent(
  ctx: ParentWakeCtx,
  project: string,
  role: string,
  row: SessionRow,
  idleSince: number,
  typeInto: NonNullable<LifecycleDeps["typeInto"]>,
  waitsDir: string,
): Promise<void> {
  if (
    row.status === "gone" ||
    row.stopping_since !== null ||
    ctx.life.clock.now() - idleSince < TL_IDLE_S * 1000 ||
    leftForLimitOf(ctx, row) ||
    waitRunning(waitsDir, row.session_id)
  )
    return;
  // A pointer typed in the last backstop interval is that pointer's chance to work: no second one now.
  const fresh = ctx.life.clock.now() - WAKE_AFTER_S * 1000;
  if (ctx.store.pointers(ownedBy(row)).some((p) => p.at > fresh)) return;
  // Only a due message wakes the parent; the pointer then names every pending one.
  const { mail, due } = dueMail(ctx.store, row, ctx.config, ctx.life.clock.now());
  if (due.length === 0) return;
  const newest = mail.at(-1);
  if (newest === undefined) return;
  const key = `parentwake:${project}:${role}:${idleSince}`;
  const now = ctx.life.clock.now();
  const last = ctx.store.latestTlWakeAct(key);
  if (
    last !== null &&
    !ctx.store.tlWakeFailedAfter(key, last.id) &&
    now - timeOf(last) < SUPPRESS_MS
  )
    return;
  // No await from the check to the append: concurrent calls cannot both pass.
  const attempt = crypto.randomUUID();
  try {
    ctx.store.appendEvent("tick.act", {
      key,
      attempt,
      card: "",
      session: row.session_id,
      action: "parentwake",
      at: now,
    });
  } catch (e) {
    recordError(ctx, project, "", "record", e);
    return;
  }
  ctx.tally.acted++;
  let error: unknown = null;
  try {
    const refused = await typeInto(row, wakePointer(mail, ctx.store));
    if (refused !== null) error = `pane push to ${row.name} refused: ${refused}`;
  } catch (e) {
    error = e;
  }
  if (error === null) return;
  // A refused push (busy pane, draft) is routine: it is retried next pass and is no tick error.
  try {
    ctx.store.appendEvent("tlwake.failed", { key, attempt });
  } catch (e) {
    recordError(ctx, project, "", "record", e);
  }
}

/** The ready floor when the config does not say. */
const DEFAULT_READY_FLOOR = 5;
const HOLD_HEADING = /^#{1,6}[ \t]+Hold[ \t]*$/m;
const PARENT_LINE = /^[ \t]*Parent card\b/m;

/** True when a line of the card body starts with "Parent card": it has no criteria by design. */
export const declaresParent = (text: string): boolean => PARENT_LINE.test(text);
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** The alarm of the ready-low message: the subject is the project, the state the ready count. */
const readyLowAlarm = (project: string, ready: number) => ({
  kind: "ready-low",
  subject: project,
  state: String(ready),
});

/**
 * The hold on the next ready-low message: the newest alarm state of the project is this ready
 * count. A ready card made ready or taken changes the count; age never ends the hold.
 */
function readyLowHold(store: Store, project: string, ready: number): boolean {
  return alarmHolds(store, readyLowAlarm(project, ready));
}

/**
 * True while a ready-low message stands for the project and the ready list has not fallen below
 * its count: the TL has the whole groom list, so a slot wake names no groom pick.
 */
function readyLowStands(store: Store, project: string, ready: number): boolean {
  const state = alarmState(store, "ready-low", project);
  return state !== null && ready >= Number(state);
}

/** How long a card named in a ready-low message stays unnamed, while its text is unchanged. */
const NAMED_AGAIN_MS = 24 * 60 * 60_000;

/**
 * The cards that a ready-low message of the project named within 24 hours, whose tell did not
 * fail, and whose stored text did not change after that message.
 */
function namedRecently(store: Store, project: string, now: number): Set<string> {
  const key = `readylow:${project}`;
  const failed = new Set(store.eventsWithKey("tlwake.failed", key).map((e) => e.data.attempt));
  const named = new Set<string>();
  for (const act of store.eventsWithKey("tick.act", key)) {
    if (act.data.action !== "tlwake" || typeof act.data.batch !== "string") continue;
    if (now - timeOf(act) >= NAMED_AGAIN_MS || failed.has(act.data.attempt)) continue;
    for (const card of act.data.batch.split(",")) {
      if (card !== "" && !editedAfter(store, card, act.id, now)) named.add(card);
    }
  }
  return named;
}

/** True when the card's stored text changed after the act of this id, within 24 hours of now. */
function editedAfter(store: Store, card: string, act: number, now: number): boolean {
  const [edit] = store.recentCardEventRows("card.text-rev", card, null, now - NAMED_AGAIN_MS);
  return edit !== undefined && edit > act;
}

/** What the ready-low pass decided for one backlog card it did not name. */
type Disposition = {
  readonly card: string;
  readonly disposition: "ready" | "waiting" | "refused" | "groom";
  readonly reason: string;
};

/**
 * The configured slots of the running workers that can serve the project's repositories, free or
 * not: the most the ready list can feed.
 */
function slotCapacity(ctx: SlotCtx, project: string): number {
  let total = 0;
  for (const [alias, m] of Object.entries(ctx.config.machines ?? {})) {
    if (alias === HQ_MACHINE || !takesEngineers(alias, m)) continue;
    if ((ctx.store.getMachinePower(alias)?.state ?? "running") !== "running") continue;
    const serves = projectRepositories(ctx.config, project).some(
      (repo) =>
        placeEngineer({
          machines: { [alias]: m },
          project: repo.key ?? project,
          running: [],
          reachable: new Set([alias]),
          maxEngineers: ctx.config.maxEngineers,
        }).ok,
    );
    if (serves) total += m.slots;
  }
  return total;
}

/** The cards, in list order, that are fit to groom, at most `limit`. */
async function groomNames(
  ctx: SlotCtx,
  open: OpenConnection,
  backlog: readonly CardView[],
  limit: number,
  skipped: Disposition[],
  gaps: Map<string, readonly string[]>,
  named: () => ReadonlySet<string>,
): Promise<string[]> {
  const names: string[] = [];
  skipParked(ctx, open, backlog, skipped);
  try {
    const { members } = await schedulingMembers(
      ctx,
      open,
      backlog.filter((c) => !isParked(ctx.store, c.id, open.devdProject, ctx.config)),
    );
    for (const c of members) {
      if (names.length >= limit) break;
      const detail = await schedulingCard(ctx, open, c.id);
      if (!detail.ok) continue;
      // A card the groom ended with a record waits for a new text; the lead is not named it again.
      if (exitedFor(ctx.store, c.id, sha256(detail.value.description))) {
        skipped.push({
          card: c.id,
          disposition: "waiting",
          reason: "the groom ended with a record for this text",
        });
        continue;
      }
      const held = await groomHold(ctx, open, c.id, detail.value, named);
      if (held !== null) {
        skipped.push({ card: c.id, ...held });
        continue;
      }
      const missing = storedCardGaps(
        ctx.config,
        ctx.store,
        open.devdProject ?? "",
        keyIn(open, c.id),
        detail.value.description,
      );
      if (missing.length > 0) gaps.set(c.id, missing);
      names.push(c.id);
    }
  } catch (error) {
    // Keep verified candidates when the remaining reads wait for a later pass.
    if (!(error instanceof TickDeferred)) throw error;
  }
  return names;
}

/**
 * Why a backlog card is not named, or null when it may be groomed: a hold, a parent card (the
 * tracker shows a sub-issue) or a repo gap. A failed sub-issue read records one error line and
 * leaves the card named as before.
 */
async function groomHold(
  ctx: SlotCtx,
  open: OpenConnection,
  card: string,
  detail: TrackerCardDetail,
  named: () => ReadonlySet<string>,
): Promise<Omit<Disposition, "card"> | null> {
  const held = backlogHold(ctx, open, card, detail, named);
  if (held !== null) return held;
  const sub = await open.tracker.hasSubIssues(trackerId(card));
  if (!sub.ok) {
    const failure = new Error(`sub-issue read failed: ${sub.error.kind}`);
    recordError(ctx, open.devdProject ?? "", card, "card", failure);
  } else if (sub.value) {
    return { disposition: "waiting", reason: "parent card: its sub-issues carry the work" };
  }
  const repoGap = await repoGapReason(ctx, open, card, detail);
  return repoGap === null ? null : { disposition: "groom", reason: repoGap };
}

/** Records each parked backlog card as waiting, with the need or the park that holds it. */
function skipParked(
  ctx: SlotCtx,
  open: OpenConnection,
  backlog: readonly CardView[],
  skipped: Disposition[],
): void {
  for (const c of backlog)
    if (isParked(ctx.store, c.id, open.devdProject, ctx.config))
      skipped.push({ card: c.id, disposition: "waiting", reason: parkedReason(ctx, open, c.id) });
}

/** The reason of a parked card: an unmet owner need names its id and text. */
function parkedReason(ctx: SlotCtx, open: OpenConnection, card: string): string {
  const need = ownerNeedsOf(ctx.store, ctx.config, open.devdProject, card).find(
    (n) => n.project === null || n.project === open.devdProject,
  );
  if (need !== undefined) return `waiting on owner need ${need.id}: ${need.what}`;
  const park = parkOf(ctx.store, card, open.devdProject, ctx.config);
  return park === null ? "owner hold: parked" : parkLine(park);
}

/** Why a backlog card is not named, or null when it may be groomed. */
export function backlogHold(
  ctx: SlotCtx,
  open: OpenConnection,
  card: string,
  detail: TrackerCardDetail,
  named: () => ReadonlySet<string>,
): Omit<Disposition, "card"> | null {
  const text = detail.description;
  if (HOLD_HEADING.test(text))
    return { disposition: "waiting", reason: "owner hold: Hold heading" };
  if (declaresParent(text))
    return { disposition: "waiting", reason: "parent card: its body declares it" };
  if (detail.blockedBy.some((b) => !blockerMet(ctx.store, open, b)))
    return { disposition: "waiting", reason: "dependency: open blocker" };
  // The text just read is the current text: store it, so a tracker edit moves the stored state
  // (a failed card becomes unreviewed) before the state is read.
  ctx.store.saveCardText({
    card_id: card,
    connection: open.name,
    title: detail.title,
    description: text,
    saved_at: ctx.life.clock.now(),
  });
  if (specFailedNow(ctx, open.devdProject ?? null, card))
    return { disposition: "refused", reason: "failed spec review of the current text" };
  // Read after the card reads, so a text edit that arrived during them counts.
  if (named().has(card))
    return { disposition: "waiting", reason: "named to the lead within 24 hours" };
  return null;
}

/** True when the card text has a Hold heading. */
export const hasHoldHeading = (text: string): boolean => HOLD_HEADING.test(text);

/** True when the card's current text has a failed spec review that the project's evidence rule keeps. */
export function specFailedNow(ctx: SlotCtx, project: string | null, card: string): boolean {
  const state = ctx.store.cardState(card);
  if (state?.state !== "draft" || state.substate !== "spec-failed") return false;
  const targets = projectEvidence(ctx.config, project);
  // The stored state is the failure; the review rows only name the evidence attempt behind it.
  const last = ctx.store.specReviewsForCard(card).at(-1);
  const linked = last === undefined ? null : ctx.store.evidenceAttemptForRound(card, last.round);
  if (linked === null) return targets === undefined;
  const target = targets?.[linked.environment];
  return (
    linked.project === project && target !== undefined && linked.binding === evidenceBinding(target)
  );
}

/**
 * True when a card waits: a blocker is open, or its newest Engineer session ended blocked and it
 * has no structured dependency, now met, to free it.
 */
function stuckBlocked(
  ctx: SlotCtx,
  open: OpenConnection,
  sessions: readonly SessionRow[],
  card: string,
  blockedBy: TrackerCardDetail["blockedBy"],
): boolean {
  if (blockedBy.some((b) => !blockerMet(ctx.store, open, b))) return true;
  return blockedNewest(sessions, card) && blockedBy.length === 0;
}

/**
 * How many of the ready cards can start. A card that cannot start does not count: no passed
 * spec review, parked, an open blocker, a blocked stop with no met dependency, or an open ask to the owner or the EM (for example an
 * owner Terraform apply). Null when a card read waits for a later pass.
 */
export async function startableCount(
  ctx: SlotCtx,
  open: OpenConnection,
  ready: readonly CardView[],
): Promise<{ count: number; unreviewed: CardView[]; excluded: Disposition[] } | null> {
  const asking = ctx.store.cardsWithOpenAsk();
  const sessions = ctx.store.listSessions();
  let count = 0;
  const unreviewed: CardView[] = [];
  const excluded: Disposition[] = [];
  try {
    const { members, complete } = await schedulingMembers(
      ctx,
      open,
      ready.filter((c) => !isParked(ctx.store, c.id, open.devdProject, ctx.config)),
    );
    if (!complete) return null;
    for (const c of members) {
      if (!(await currentSpecPassed(ctx, open, c.id))) {
        unreviewed.push(c);
        continue;
      }
      if (asking.has(c.id)) continue;
      const detail = await schedulingCard(ctx, open, c.id);
      if (!detail.ok || stuckBlocked(ctx, open, sessions, c.id, detail.value.blockedBy)) continue;
      const repoGap = await repoGapReason(ctx, open, c.id, detail.value);
      if (repoGap !== null) {
        excluded.push({ card: c.id, disposition: "groom", reason: repoGap });
        continue;
      }
      count++;
    }
  } catch (error) {
    if (error instanceof TickDeferred) return null;
    throw error;
  }
  return { count, unreviewed, excluded };
}

/**
 * Tells the project's TL, when a worker has a free slot and the ready list is below `tick.ready_floor`
 * and the backlog holds a card to groom: one with no open blocker, no Hold heading, and not a
 * failed spec review of the same text. Names the verified candidates; unread cards remain for a later pass.
 */
export async function wakeReadyLow(ctx: SlotCtx, project: string): Promise<void> {
  const floor = ctx.config.tick?.ready_floor ?? DEFAULT_READY_FLOOR;
  const tl = ctx.store.newestSessionNamed(`tl:${project}`);
  if (tl === null || tl.status === "gone" || tl.stopping_since !== null) return;
  const open = connectionOf(ctx, project);
  if (open === null) return;
  // The groom owns the work while it runs: the lead is told nothing about it.
  if (groomOpen(ctx.store, project)) return;
  // The shortfall needs no free slot: it can exist while every worker implements.
  const capacity = slotCapacity(ctx, project);
  if (capacity === 0) return;
  const cache = { store: ctx.store, clock: ctx.life.clock };
  const ready = await listCards(cache, open, true);
  if (!ready.ok) return;
  const readiness = await startableCount(ctx, open, ready.value);
  if (readiness === null) return;
  const { count, unreviewed, excluded } = readiness;
  if (count >= floor) {
    // The count is at the floor: the next shortfall is a new state.
    clearAlarm(ctx.store, "ready-low", project);
    recordFloorMet(ctx, project, { count, floor, excluded });
    return;
  }
  const shortfall = Math.min(floor - count, capacity);
  const key = `readylow:${project}`;
  const now = ctx.life.clock.now();
  if (readyLowHold(ctx.store, project, count)) return;
  const backlog = await listBacklog(cache, open);
  if (!backlog.ok) return;
  const skipped: Disposition[] = [...excluded];
  const gaps = new Map<string, readonly string[]>();
  const names = await groomNames(
    ctx,
    open,
    [...unreviewed, ...backlog.value],
    shortfall,
    skipped,
    gaps,
    () => namedRecently(ctx.store, project, now),
  );
  recordDispositions(ctx, project, {
    count,
    floor,
    shortfall,
    names,
    gaps,
    skipped,
    backlog: backlog.value.length,
  });
  // No verified name yet (the card reads may wait for a later pass): send nothing.
  if (names.length === 0) return;
  await sendReadyLow(ctx, project, {
    key,
    names,
    count,
    floor,
    now,
    gaps,
    parkProject: open.devdProject,
  });
}

/** The floor is met, so nothing is named; a card left out for its repos is still recorded. */
function recordFloorMet(
  ctx: SlotCtx,
  project: string,
  d: { count: number; floor: number; excluded: readonly Disposition[] },
): void {
  if (d.excluded.length === 0) return;
  recordDispositions(ctx, project, {
    count: d.count,
    floor: d.floor,
    shortfall: 0,
    names: [],
    gaps: new Map(),
    skipped: d.excluded,
    backlog: 0,
    floorMet: true,
  });
}

/**
 * Records what the pass decided for each card, or why none exists. An unchanged record adds no
 * event, so a repeated pass stays silent.
 */
function recordDispositions(
  ctx: SlotCtx,
  project: string,
  d: {
    count: number;
    floor: number;
    shortfall: number;
    names: readonly string[];
    gaps: ReadonlyMap<string, readonly string[]>;
    skipped: readonly Disposition[];
    backlog: number;
    /** The ready count meets the floor, so no candidate was looked for. */
    floorMet?: boolean;
  },
): void {
  const key = `readylow-disposition:${project}`;
  const named: Disposition[] = d.names.map((card) => {
    const missing = d.gaps.get(card);
    return missing === undefined
      ? {
          card,
          disposition: "waiting",
          reason: "named to the lead: awaits spec review and promotion to ready",
        }
      : { card, disposition: "groom", reason: missing.join("; ") };
  });
  const cards = [...named, ...d.skipped];
  const reason =
    d.names.length > 0 || d.floorMet === true
      ? null
      : d.backlog === 0
        ? "no candidate: the backlog is empty"
        : "no candidate: every backlog card waits or is refused";
  const signature = sha256(JSON.stringify([d.count, d.shortfall, cards, reason]));
  const last = ctx.store.eventsWithKey("readylow.disposition", key).at(-1);
  if (last !== undefined && last.data.signature === signature) return;
  try {
    ctx.store.appendEvent("readylow.disposition", {
      key,
      at: ctx.life.clock.now(),
      ready: d.count,
      floor: d.floor,
      shortfall: d.shortfall,
      cards,
      reason,
      signature,
    });
  } catch (e) {
    recordError(ctx, project, cards[0]?.card ?? "", "record", e);
  }
}

async function sendReadyLow(
  ctx: SlotCtx,
  project: string,
  m: {
    key: string;
    names: readonly string[];
    count: number;
    floor: number;
    now: number;
    gaps: ReadonlyMap<string, readonly string[]>;
    parkProject: string | undefined;
  },
): Promise<void> {
  const { key, count, floor, now } = m;
  const attempt = crypto.randomUUID();
  try {
    // One write transaction from the rechecks to the append: no other call or process can pass
    // the same check, or park a named card, between them. The named batch, the check of the
    // named cards and the alarm state are written together.
    ctx.store.atomicallyNow(() => {
      if (readyLowHold(ctx.store, project, count)) return;
      const named = namedRecently(ctx.store, project, now);
      const names = m.names.filter(
        (c) =>
          !named.has(c) &&
          !isParked(ctx.store, c, m.parkProject, ctx.config) &&
          issueListed(ctx.config, m.parkProject, c),
      );
      // The act records the cards that go out, so a card dropped here is not counted as named.
      if (names.length === 0) return;
      ctx.store.appendEvent("tick.act", {
        key,
        attempt,
        card: names[0] ?? "",
        session: null,
        action: "tlwake",
        at: now,
        ready: count,
        batch: names.join(","),
      });
      ctx.tally.acted++;
      sendAlarm(ctx.store, readyLowAlarm(project, count), {
        type: "message",
        from: "owner",
        to: `tl:${project}`,
        kind: "ready-low",
        text: readyLowText(names, m.gaps, count, floor),
      });
    });
  } catch (e) {
    recordError(ctx, project, m.names[0] ?? "", "record", e);
  }
}

function readyLowText(
  names: readonly string[],
  gaps: ReadonlyMap<string, readonly string[]>,
  count: number,
  floor: number,
): string {
  const list = names.map((c) => {
    const missing = gaps.get(c);
    return missing === undefined ? c : `${c} (missing: ${missing.join("; ")})`;
  });
  const gapNote =
    gaps.size === 0
      ? ""
      : ` A card with missing fields cannot be parked: groom them, or record an owner need for a fact only the owner can give: devd owner-need add <card> "<what>" --kind <kind> --resource <name>. The need holds the card until it is met.`;
  return `devd tick: ready-low: ${count} ready, floor ${floor}. Groom in this order: ${list.join(", ")}. Park each one that must wait, with the reason, so the tick stops naming it: ${parkCommand("<card>")}.${gapNote}`;
}
