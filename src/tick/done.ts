import type { CardStage } from "../core/card-stage.ts";
import type { Clock } from "../core/clock.ts";
import { devdHome, namespaceOf } from "../core/config.ts";
import { landingsFold } from "../core/folds/landings.ts";
import { CardId, cardKey, trackerIdSafe } from "../core/ids.ts";
import { issueListed } from "../core/issue-allowlist.ts";
import { err, type Result } from "../core/result.ts";
import type { LandedEvents, Store, TrackerCardRow } from "../core/store.ts";
import { accept, acceptLanding, symptomHeld } from "../flow/accept.ts";
import { holdingRefusal, mergeOnlyHolds } from "../flow/acceptance.ts";
import { noEnvironmentNow } from "../pmv/landed-env.ts";
import { waivedReasons } from "../pmv/pmv.ts";
import { hasLocalSupervisor } from "../sessions/local-supervisor.ts";
import {
  type CardError,
  commentCard,
  describeCardError,
  type OpenConnection,
  openConnection,
  openKeyFileConnection,
  readCard,
  rememberRead,
  showCardBody,
} from "../trackers/cards.ts";
import { liveRead } from "../trackers/request-timing.ts";
import type { TrackerCardDetail } from "../trackers/tracker.ts";
import { TICK_FINISH_MS, TICK_FINISH_READS, TickDeferred } from "./calls.ts";
import { admitFailure, sendFailure } from "./fail.ts";
import { deferredFirst, inLane } from "./fair.ts";
import { recordError, type TickCtx } from "./pass.ts";

/** True for a stage that has nothing left to move: the card is done or canceled. */
const stageOver = (stage: CardStage): boolean => stage === "done" || stage === "canceled";

/** What the rule reads of a pass. */
export type FinishCtx = Pick<TickCtx, "config" | "env" | "tracker" | "store" | "failed" | "tally"> &
  Partial<Pick<TickCtx, "tell" | "calls">>;

/** Counts the failure tells one pass admitted. All projects of a pass share it. */
type Quota = { admitted: number };

/** The quota of each pass: its call deadlines, or the tally of a ctx that has no calls. */
const quotas = new WeakMap<object, Quota>();

const quotaOf = (ctx: FinishCtx): Quota => {
  const pass = ctx.calls ?? ctx.tally;
  const held = quotas.get(pass) ?? { admitted: 0 };
  quotas.set(pass, held);
  return held;
};

/** Writes the act of `card`, then tells the TL, or `to`, when the pass admits it; else nothing. */
async function failTell(
  ctx: FinishCtx,
  quota: Quota,
  project: string,
  card: string,
  code: string,
  error: string,
  to?: string,
): Promise<void> {
  if (!admitFailure(ctx, project, card, code, quota.admitted)) return;
  quota.admitted++;
  await sendFailure(ctx, project, card, code, error, to);
}

/**
 * True when the card rests on its merge and the checks of the merged head, with the repo config
 * read now. Only the tick's own finish path asks: a card with a local supervisor never does.
 */
function mergeOnly(ctx: Pick<FinishCtx, "config" | "store">, card: string): boolean {
  return mergeOnlyHolds(ctx.store, card, {
    noEnvironmentNow: () => noEnvironmentNow(ctx.config, ctx.store, card),
  });
}

/**
 * True when the stored post-merge verdict of the card at `commit` holds `PASS`, or fails only
 * criteria that carry a waiver for this commit. An unreadable list is not a pass. With `merged`
 * (see `mergeOnly`), a card that rests on its merge holds with no verdict.
 */
export function checkHolds(
  store: Store,
  card: string,
  commit: string,
  landed: LandedEvents = store,
  merged = false,
): boolean {
  if (merged) return !symptomHeld(store, card);
  const verdict = store.getPmvVerdict(card, commit);
  // A reopen newer than the stored verdict voids it: the card is verified again.
  if (
    verdict !== null &&
    (store.cardEventsOfKind(card, "verify.reopened").at(-1)?.at ?? 0) > verdict.at
  )
    return false;
  return (
    !symptomHeld(store, card) &&
    holdingRefusal(waivedReasons(store, card, commit, landed), card, commit, verdict) === null
  );
}

/** The first line under the card's `## Goal` heading; the card title when there is none. */
function goalOf(description: string, title: string): string {
  const lines = description.split(/\r?\n/);
  const at = lines.findIndex((l) => l.trim().toLowerCase() === "## goal");
  if (at < 0) return title;
  const line = lines.slice(at + 1).find((l) => l.trim() !== "" && !l.startsWith("#"));
  return line?.trim() ?? title;
}

/** The closeout text: What, Why, How, Next, from the card and its landing. */
function closeoutText(
  title: string,
  description: string,
  commit: string,
  followups: readonly string[],
  merged: boolean,
): string {
  const how = merged
    ? `landed as ${commit.slice(0, 12)}; merged with the repo's checks green.`
    : `landed as ${commit.slice(0, 12)}; the post-merge check passed.`;
  return [
    `What: ${title}.`,
    `Why: ${goalOf(description, title)}`,
    `How: ${how}`,
    `Next: ${followups.length === 0 ? "none" : followups.join("; ")}.`,
  ].join(" ");
}

/**
 * A landed card of the connection that no `card.finished` event has covered since its landing,
 * or whose newest `verify.reopened` is newer than its newest `card.finished`.
 */
export function pendingCards(ctx: Pick<FinishCtx, "store">, connection: string): string[] {
  const of = ctx.store.fold(landingsFold).get(connection);
  if (of === undefined) return [];
  const { landed, finished } = of;
  const reopened = new Map<string, number>();
  for (const e of ctx.store.eventsOfKind("verify.reopened"))
    if (typeof e.data.card === "string") reopened.set(e.data.card, e.id);
  return [...landed]
    .filter(([card, id]) => {
      const done = finished.get(card) ?? 0;
      return done < id || (reopened.get(card) ?? 0) > done;
    })
    .map(([card]) => card);
}

/** A landed card that a `card.finished` event covers, with the landed commit its check holds for. */
function finishedCards(
  ctx: FinishCtx,
  connection: string,
  eligible: ReadonlySet<string>,
  landedEvents: LandedEvents,
): { card: string; commit: string }[] {
  const pending = new Set(pendingCards(ctx, connection));
  const landed = ctx.store.fold(landingsFold).get(connection)?.landed.keys() ?? [];
  const found: { card: string; commit: string }[] = [];
  for (const card of landed) {
    if (!eligible.has(card)) continue;
    const id = trackerIdSafe(card);
    const commit = ctx.store.landingCommit(CardId.parse(card));
    if (pending.has(card) || !id.success || commit === null) continue;
    if (checkHolds(ctx.store, card, commit, landedEvents, mergeOnly(ctx, card)))
      found.push({ card, commit });
  }
  return found;
}

/**
 * Moves each finished card whose cached tracker state is not Done to Done. The cache picks the
 * candidates; each is read first, and one the tracker shows closed is left. A failed move
 * leaves the cache as it was and is tried again next pass.
 */
async function moveFinished(
  ctx: FinishCtx,
  clock: Clock,
  project: string,
  connection: string,
  landedEvents: LandedEvents,
): Promise<void> {
  const cached = ctx.store
    .listTrackerCards()
    .filter((c) => c.connection === connection)
    .map((c) => c.linear_id);
  // The cache holds tracker ids; a landing, a session and the finish event hold the key.
  const namespace = namespaceOf(ctx.config, connection);
  const keyOf = (id: string) => (namespace === undefined ? id : cardKey(namespace, id));
  const eligible = new Set(
    cached
      .filter(
        (id) =>
          !stageOver(ctx.store.cardStage(keyOf(id))) &&
          issueListed(ctx.config, project, id) &&
          !hasLocalSupervisor(ctx.store, project, keyOf(id)),
      )
      .map((id) => keyOf(id)),
  );
  const stale = finishedCards(ctx, connection, eligible, landedEvents);
  if (stale.length === 0) return;
  const open = openKeyFileConnection(ctx.config, project, devdHome(ctx.env), ctx.tracker);
  if (!open.ok) {
    recordError(ctx, project, null, "card", describeCardError(open.error));
    return;
  }
  for (const { card, commit } of stale) {
    try {
      // The cache can be stale: a card moved to another team has a new id and its own states.
      const read = await liveRead(() => readCard(open.value, card));
      if (!read.ok) {
        recordError(ctx, project, card, "card", describeCardError(read.error));
        continue;
      }
      // The read is stored beside the card's own stage; a person's cancel is taken here.
      rememberRead({ store: ctx.store, clock }, open.value, read.value);
      if (stageOver(ctx.store.cardStage(card))) continue;
      const merged = mergeOnly(ctx, card);
      const moved = await acceptLanding({ store: ctx.store, clock }, open.value, card, merged, {
        actor: "tick",
        cause: "moveFinished",
        commit,
        currentId: read.value.id,
      });
      if (!moved.ok) {
        recordError(ctx, project, card, "card", describeCardError(moved.error));
      }
    } catch (e) {
      if (e instanceof TickDeferred) continue;
      recordError(ctx, project, card, "card", e);
    }
  }
}

/** The texts of the card's follow-ups that are still open or were filed: the Next of a closeout. */
function followupTexts(store: Store, connection: string, card: string): string[] {
  return store
    .listFollowups({ connection, card })
    .filter((f) => f.status === "open" || f.status === "filed")
    .map((f) => f.text.trim().replace(/\.$/, ""));
}

/** What went wrong in `finishCard`: the failure to tell the TL, and its code. */
type Failed = {
  readonly error: CardError | string;
  readonly code: string;
  /** A Done card's closeout stayed missing past the third pass: record nothing. */
  readonly quiet?: boolean;
};

/** The failed passes that write `tick.error`: the first one writes it and the one event. */
const MISSING_CLOSEOUT_PASSES = 1;

/** How often a Done card whose closeout is recorded missing is read, and the event of each read. */
export const MISSING_READ_EVERY_MS = 24 * 60 * 60 * 1000;
const MISSING_READ = "card.closeout-missing-read";

/**
 * The failed passes of a Done card whose closeout is missing, and whether the first one
 * was recorded. The store holds them as events of the card, since its last clear.
 */
function missCount(ctx: FinishCtx, card: string, connection: string): number {
  let misses = 0;
  for (const e of ctx.store.cardEvents(card)) {
    if (e.data.connection !== connection) continue;
    if (e.kind === "card.closeout-missing") misses = MISSING_CLOSEOUT_PASSES;
    else if (e.kind === "card.closeout-miss-cleared") misses = 0;
  }
  return misses;
}

/** Forgets the missing-closeout count of the card; writes nothing when there is none. */
function clearMisses(ctx: FinishCtx, card: string, connection: string): void {
  if (missCount(ctx, card, connection) > 0)
    ctx.store.appendEvent("card.closeout-miss-cleared", { card, connection });
}

/** Counts one more failed pass; returns the count. The first pass writes the one event. */
function countMiss(ctx: FinishCtx, card: string, connection: string): number {
  const misses = missCount(ctx, card, connection) + 1;
  if (misses === MISSING_CLOSEOUT_PASSES) {
    ctx.store.appendEvent("card.closeout-missing", { card, connection });
    // This pass was the read: the next one waits for the daily cadence.
    ctx.store.appendEvent(MISSING_READ, { card, connection });
  }
  return misses;
}

const describe = (e: CardError | string): string =>
  typeof e === "string" ? e : describeCardError(e);

/**
 * The form two closeout texts are compared in: the tracker may return the comment with
 * CRLF line ends, escaped markdown characters, trailing spaces and extra blank lines.
 * The ends are not trimmed: a changed trailing line end is a changed text.
 */
export function closeoutForm(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/\\([[\]`*_])/g, "$1")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n");
}

/** Whether the card holds the closeout, and how many comments it holds. */
type Read = { readonly found: boolean; readonly count: number };

/**
 * Reads the card's comments and looks for one that equals `body` in its normal form. A claim
 * with no text (`handWritten`) has no posted text to equal: the tick only rebuilds one, and a
 * person wrote the closeout. Then a comment that starts with `What:` counts.
 */
export async function storedCloseout(
  ctx: FinishCtx,
  clock: Clock,
  open: OpenConnection,
  card: string,
  body: string,
  known?: TrackerCardDetail,
  handWritten = false,
): Promise<Read | CardError> {
  const shown = await showCardBody({ store: ctx.store, clock }, open, card, known);
  if (!shown.ok) return shown.error;
  const want = closeoutForm(body);
  const found = shown.value.comments.some((c) =>
    handWritten ? c.startsWith("What:") : closeoutForm(c) === want,
  );
  return { found, count: shown.value.comments.length };
}

/**
 * Reads the closeout back. A claim with text that the tracker lacks, and that was never
 * posted, is posted once and read back again; a post is never repeated.
 */
async function verifyCloseout(
  ctx: FinishCtx,
  clock: Clock,
  open: OpenConnection,
  card: string,
  posted: string,
  hasText: boolean,
  known?: TrackerCardDetail,
): Promise<Read | CardError | string> {
  const stored = await storedCloseout(ctx, clock, open, card, posted, known, !hasText);
  if (!("kind" in stored) && stored.found) return stored;
  if ("kind" in stored || !hasText || ctx.store.closeoutPosted(card, open.name)) return stored;
  const sent = await commentCard(open, card, posted);
  if (!sent.ok) return sent.error;
  ctx.store.markCloseoutPosted(card, open.name);
  return storedCloseout(ctx, clock, open, card, posted, undefined, !hasText);
}

/**
 * Reads a card to finish. A Done card whose closeout is recorded missing is read at most once
 * in `MISSING_READ_EVERY_MS`, counted from its last read in the store; before then it is a quiet failure.
 */
async function readFinishing(
  ctx: FinishCtx,
  clock: Clock,
  open: OpenConnection,
  card: string,
): Promise<Result<TrackerCardDetail, Failed>> {
  const missing = missCount(ctx, card, open.name) >= MISSING_CLOSEOUT_PASSES;
  const since = clock.now() - MISSING_READ_EVERY_MS;
  if (missing && ctx.store.hasRecentCardEvent(MISSING_READ, card, null, since))
    return err({ error: `the closeout of ${card} is missing`, code: "closeout", quiet: true });
  // Any read that was sent counts, failed or not; a read the pass refused was not sent.
  const note = () => {
    if (missing) ctx.store.appendEvent(MISSING_READ, { card, connection: open.name });
  };
  let read: Result<TrackerCardDetail, CardError>;
  try {
    read = await readCard(open, card);
  } catch (e) {
    if (!(e instanceof TickDeferred)) note();
    throw e;
  }
  note();
  if (!read.ok) return err({ error: read.error, code: "card" });
  // A canceled card has no closeout to check: it is neither posted nor read back.
  rememberRead({ store: ctx.store, clock }, open, read.value);
  if (ctx.store.cardStage(card) === "canceled")
    return err({ error: `${card} is canceled`, code: "closeout", quiet: true });
  return read;
}

/**
 * Posts the closeout once (or repairs a claim the tracker lacks), reads it back, and moves the card to Done only when the stored
 * text equals the posted text. A card that is Done already is not moved again.
 */
async function finishCard(
  ctx: FinishCtx,
  clock: Clock,
  open: OpenConnection,
  card: string,
  commit: string,
): Promise<Failed | null> {
  const read = await readFinishing(ctx, clock, open, card);
  if (!read.ok) return read.error;
  const isDone = ctx.store.cardStage(card) === "done";
  if (!isDone) clearMisses(ctx, card, open.name);
  const merged = mergeOnly(ctx, card);
  const body = closeoutText(
    read.value.title,
    read.value.description,
    commit,
    followupTexts(ctx.store, open.name, card),
    merged,
  );
  // A Done card is checked every pass until its closeout shows: its first read holds the
  // comments, so it is not read again unless this pass posts one.
  let current: TrackerCardDetail | undefined = isDone ? read.value : undefined;
  if (ctx.store.claimCloseout(card, open.name, body) === "claimed") {
    current = undefined;
    const sent = await commentCard(open, card, body);
    if (!sent.ok) {
      ctx.store.releaseCloseout(card, open.name);
      return { error: sent.error, code: "closeout" };
    }
    ctx.store.markCloseoutPosted(card, open.name);
  }
  // An earlier claim keeps its own text: that is the text the tracker holds.
  const claimed = ctx.store
    .cardEvents(card)
    .findLast((e) => e.kind === "card.closeout" && typeof e.data.text === "string")?.data.text;
  const posted = typeof claimed === "string" ? claimed : body;
  const stored = await verifyCloseout(
    ctx,
    clock,
    open,
    card,
    posted,
    typeof claimed === "string",
    current,
  );
  if (typeof stored === "string" || "kind" in stored) return { error: stored, code: "closeout" };
  if (!stored.found) {
    const error = `the closeout of ${card} was not found in the tracker as posted (posted length ${posted.length}, ${stored.count} comments found)`;
    const misses = isDone ? countMiss(ctx, card, open.name) : 0;
    return { error, code: "closeout", quiet: misses > 1 };
  }
  clearMisses(ctx, card, open.name);
  if (!isDone) {
    const moved = await acceptLanding({ store: ctx.store, clock }, open, card, merged, {
      actor: "tick",
      cause: "finishCard",
      commit,
    });
    if (!moved.ok) return { error: moved.error, code: "done" };
  }
  return null;
}

/** The card and commit when the post-merge check holds; none when it does not or cannot be read. */
function readyOf(
  ctx: Pick<FinishCtx, "config" | "store">,
  card: string,
  landedEvents: LandedEvents,
  merged: boolean,
): { card: string; commit: string }[] {
  if (!trackerIdSafe(card).success) return [];
  const { store } = ctx;
  try {
    const commit = store.landingCommit(CardId.parse(card));
    return commit !== null &&
      checkHolds(store, card, commit, landedEvents, merged && mergeOnly(ctx, card))
      ? [{ card, commit }]
      : [];
  } catch {
    // The judge below reports an unreadable verdict.
    return [];
  }
}

/** Finishes each ready card, reading the tracker key once; a key that fails is one error. */
async function finishReady(
  ctx: FinishCtx,
  clock: Clock,
  quota: Quota,
  project: string,
  ready: readonly { card: string; commit: string }[],
): Promise<void> {
  if (ready.length === 0) return;
  inLane(ctx, "finish");
  const open = openKeyFileConnection(ctx.config, project, devdHome(ctx.env), ctx.tracker);
  if (!open.ok) {
    recordError(ctx, project, null, "card", describeCardError(open.error));
    return;
  }
  for (const { card, commit } of deferredFirst(ctx, ready, (r) => r.card))
    await finishOne(ctx, clock, quota, project, open.value, card, commit);
}

/**
 * Rule 4: moves each landed card whose post-merge check holds to Done and posts its closeout
 * once. A card with a failed or open criterion, or no verdict, is not touched and gets no
 * tracker call. The key is read from `linear.key_file`, or the poll env file when the config
 * has none; when that fails, the pass records one error and makes no tracker call.
 */
export async function finishLanded(ctx: FinishCtx, clock: Clock, project: string): Promise<void> {
  // Its own time and read share: the steps before it cannot starve it.
  if (ctx.calls === undefined) return finishSteps(ctx, clock, project);
  await ctx.calls.withOwnShare(TICK_FINISH_MS, TICK_FINISH_READS, () =>
    finishSteps(ctx, clock, project),
  );
}

async function finishSteps(ctx: FinishCtx, clock: Clock, project: string): Promise<void> {
  const connection = ctx.config.projects?.[project]?.connection;
  if (connection === undefined) return;
  const quota = quotaOf(ctx);
  const landedEvents = ctx.store.landedEventsSnapshot("pmv.waived", "pmv.unwaived");
  inLane(ctx, "finish");
  const ready = pendingCards(ctx, connection)
    .filter((card) => issueListed(ctx.config, project, card))
    .filter((card) => !hasLocalSupervisor(ctx.store, project, card))
    .flatMap((card) => readyOf(ctx, card, landedEvents, true));
  await finishReady(ctx, clock, quota, project, ready);
  await moveFinished(ctx, clock, project, connection, landedEvents);
  await moveSatisfied(ctx, clock, project, connection);
}

/** The closeout text of a card that finished as already satisfied. */
function satisfiedCloseout(
  title: string,
  description: string,
  commit: string,
  followups: readonly string[],
): string {
  return [
    `What: ${title}.`,
    `Why: ${goalOf(description, title)}`,
    `How: already satisfied; every criterion was proved on ${commit.slice(0, 12)}, the default branch tip, and no change was needed.`,
    `Next: ${followups.length === 0 ? "none" : followups.join("; ")}.`,
  ].join(" ");
}

/** A card that finished as already satisfied and is not Done in the cached tracker state. */
type SatisfiedCard = { card: string; commit: string; row: TrackerCardRow };

function satisfiedPending(ctx: FinishCtx, project: string, connection: string): SatisfiedCard[] {
  const commits = new Map<string, string>();
  for (const e of ctx.store.eventsOfKind("card.done"))
    if (typeof e.data.card === "string" && typeof e.data.satisfied === "string")
      commits.set(e.data.card, e.data.satisfied);
  if (commits.size === 0) return [];
  // The cache holds tracker ids; a landing, a session and the finish event hold the key.
  const namespace = namespaceOf(ctx.config, connection);
  const keyOf = (id: string) => (namespace === undefined ? id : cardKey(namespace, id));
  return ctx.store
    .listTrackerCards()
    .filter(
      (c) =>
        c.connection === connection &&
        ctx.store.cardStage(keyOf(c.linear_id)) !== "done" &&
        commits.has(keyOf(c.linear_id)),
    )
    .filter((c) => issueListed(ctx.config, project, c.linear_id))
    .filter((c) => !hasLocalSupervisor(ctx.store, project, keyOf(c.linear_id)))
    .filter((c) => ctx.store.landingCommit(CardId.parse(keyOf(c.linear_id))) === null)
    .flatMap((row) => {
      const key = keyOf(row.linear_id);
      const commit = commits.get(key);
      const id = trackerIdSafe(row.linear_id);
      return commit !== undefined && id.success ? [{ card: key, commit, row }] : [];
    });
}

/** Posts the closeout of one satisfied card once, then moves it to Done; null on success. */
async function finishSatisfied(
  ctx: FinishCtx,
  clock: Clock,
  open: OpenConnection,
  { card, commit, row }: SatisfiedCard,
): Promise<string | null> {
  const body = satisfiedCloseout(
    row.title,
    ctx.store.latestCardText(card)?.description ?? "",
    commit,
    followupTexts(ctx.store, open.name, card),
  );
  if (ctx.store.claimCloseout(card, open.name, body) === "claimed") {
    const sent = await commentCard(open, card, body);
    if (!sent.ok) {
      ctx.store.releaseCloseout(card, open.name);
      return describeCardError(sent.error);
    }
    ctx.store.markCloseoutPosted(card, open.name);
  }
  const moved = await accept({ store: ctx.store, clock }, open, card, "satisfied", {
    actor: "tick",
    cause: "moveSatisfied",
    commit,
  });
  return moved.ok ? null : describeCardError(moved.error);
}

/**
 * Moves each card that finished as already satisfied to Done after its closeout is posted
 * once. The card has no landing and no post-merge check: its recorded proofs were read when
 * it finished. A failed call is tried again next pass.
 */
async function moveSatisfied(
  ctx: FinishCtx,
  clock: Clock,
  project: string,
  connection: string,
): Promise<void> {
  const pending = satisfiedPending(ctx, project, connection);
  if (pending.length === 0) return;
  const open = openKeyFileConnection(ctx.config, project, devdHome(ctx.env), ctx.tracker);
  if (!open.ok) {
    recordError(ctx, project, null, "card", describeCardError(open.error));
    return;
  }
  for (const found of pending) {
    try {
      const failed = await finishSatisfied(ctx, clock, open.value, found);
      if (failed !== null) recordError(ctx, project, found.card, "card", failed);
    } catch (e) {
      if (!(e instanceof TickDeferred)) recordError(ctx, project, found.card, "card", e);
    }
  }
}

/** Close just the supervised card through the normal tracker and proof gates. */
export async function finishLocalLanding(
  ctx: FinishCtx,
  clock: Clock,
  project: string,
  card: string,
): Promise<void> {
  const connection = ctx.config.projects?.[project]?.connection;
  if (connection === undefined || !pendingCards(ctx, connection).includes(card)) return;
  const landedEvents = ctx.store.landedEventsSnapshot("pmv.waived", "pmv.unwaived");
  const [ready] = readyOf(ctx, card, landedEvents, false);
  if (ready === undefined) return;
  const open = openConnection(ctx.config, project, ctx.env, ctx.tracker);
  if (!open.ok) {
    recordError(ctx, project, card, "card", describeCardError(open.error));
    return;
  }
  const { tell: _tell, ...local } = ctx;
  await finishOne(local, clock, quotaOf(ctx), project, open.value, card, ready.commit);
  if (local.failed) ctx.failed = true;
}

/**
 * Tells the project TL or the in-scope EM once that `card` landed. The `card.em-notified`
 * event makes a repeat a no-op. A failed tell is a `tick.error` and returns false, so the
 * caller keeps the card pending. Every card kind is told. True when the card may be finished.
 * @public The send-site tests run it.
 */
export async function tellLanded(
  ctx: FinishCtx,
  project: string,
  connection: string,
  card: string,
  commit: string,
): Promise<boolean> {
  if (ctx.tell === undefined) return true;
  if (ctx.store.emNotified(card)) return true;
  const owner = `tl:${project}`;
  const ownerRunning = ctx.store
    .runningSessions()
    .some(
      (session) => session.role === "tl" && session.name === owner && session.project === project,
    );
  const scope = ctx.config.em?.projects;
  if (!ownerRunning && scope !== undefined && !scope.includes(project)) return true;
  const recipient = ownerRunning ? owner : "em";
  // At least once: the notice is sent first and the marker follows. A tick that stops
  // between the two may send the notice once more; a notice is never marked sent unsent.
  const line = `devd tick: ${card} landed at ${commit.slice(0, 12)} and is finished.`;
  const res = await ctx.tell(["tell", recipient, line], undefined, undefined, "card-landed");
  if (res.exitCode !== 0) {
    const why = (res.stderr || res.stdout).trim();
    recordError(
      ctx,
      project,
      card,
      "record",
      `tell ${recipient} failed (exit ${res.exitCode}): ${why}`,
    );
    return false;
  }
  ctx.store.appendEvent("card.em-notified", { card, connection, commit });
  return true;
}

/** Finishes one landed card. A read the pass cap refused leaves it for the next pass. */
async function finishOne(
  ctx: FinishCtx,
  clock: Clock,
  quota: Quota,
  project: string,
  open: OpenConnection,
  card: string,
  commit: string,
): Promise<void> {
  try {
    const failed = await finishCard(ctx, clock, open, card, commit);
    if (failed === null) {
      // The card is finished after routing the notice: a failed tell leaves it
      // pending, and the next pass finishes it again without a second comment or move.
      if (await tellLanded(ctx, project, open.name, card, commit))
        ctx.store.appendEvent("card.finished", { card, connection: open.name, commit });
      return;
    }
    if (failed.quiet === true) return;
    const error = describe(failed.error);
    recordError(ctx, project, card, "card", error);
    if (failed.code !== "card") await failTell(ctx, quota, project, card, failed.code, error);
  } catch (e) {
    if (e instanceof TickDeferred) return;
    recordError(ctx, project, card, "card", e);
  }
}
