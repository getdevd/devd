import { existsSync, rmSync } from "node:fs";
import { specSeriesCapped } from "../cli/review-spec.ts";
import { parseOpenDecisions } from "../core/card-sections.ts";
import { textSha } from "../core/card-state.ts";
import { type LinearId, sameCard, trackerId, trackerIdOf } from "../core/ids.ts";
import { standInAddresses } from "../core/stand-in.ts";
import type { BlockerRow } from "../core/store.ts";
import { admissionRefusalOf } from "../sessions/admit.ts";
import {
  type CardView,
  editCard,
  keyIn,
  listBacklog,
  listCards,
  milestoneMatches,
  milestoneSetOf,
  type OpenConnection,
  observedOf,
  readCard,
  repairCardsOf,
  withRepairCards,
} from "../trackers/cards.ts";
import { moveStage, moveToBacklog } from "../trackers/stage.ts";
import type { TrackerCardDetail } from "../trackers/tracker.ts";
import { recordCardEdit } from "./card-rev.ts";
import {
  connectionOf,
  type SlotCtx,
  schedulingCard,
  schedulingMembers,
  specKey,
} from "./finish.ts";
import {
  exitedFor,
  GROOM_FAILURES,
  GROOM_INPUT_TOKEN_LIMIT,
  GROOM_MAX_AGE_MS,
  GROOM_TEXT_CHANGES,
  GROOM_WRITER_ROUNDS,
  type GroomExit,
  type GroomState,
  handedOver,
  outputVerdict,
  readGroom,
  recordExit,
  recordSpend,
  repairable,
  sha256,
  type Usage,
  writeGroom,
} from "./groom-state.ts";
import {
  CLAIM_GRACE_MS,
  claimedAt,
  groomDir,
  launchId,
  launchUnit,
  type ReviewDone,
  readInput,
  readResult,
  type UnitDone,
  unitName,
  unitsReady,
} from "./groom-unit.ts";
import { isParked } from "./park.ts";
import { backlogHold, hasHoldHeading, specFailedNow, startableCount } from "./tl-wake.ts";

const DEFAULT_READY_FLOOR = 5;

function save(ctx: Pick<SlotCtx, "store">, state: GroomState): void {
  writeGroom(ctx.store, state);
}

/** Records one step of the groom of a card: the pick, a verdict, a writer round, a save, the move. */
function step(
  ctx: Pick<SlotCtx, "store">,
  s: GroomState,
  name: string,
  data: Parameters<SlotCtx["store"]["appendEvent"]>[1] = {},
): void {
  ctx.store.appendEvent("groom.step", {
    key: `groom-step:${s.card}`,
    card: s.card,
    step: name,
    ...data,
  });
}

/** Adds the tokens and cost of one call. */
function spend(run: GroomState, usage: Usage | undefined): void {
  if (usage === undefined) return;
  run.input_tokens += usage.input_tokens;
  run.output_tokens += usage.output_tokens;
  run.cost_usd += usage.cost_usd;
}

/**
 * The groom of the tick: when the project's ready count is below `tick.ready_floor`, reviews
 * the next Backlog card of the current milestone, moves a PASS card to Todo, and for a FAIL makes
 * one writer call from code, within the checks of `editRefusal`. A card that cannot be fixed that
 * way leaves through one record. It needs no lead session and sends no message to a lead.
 */
export async function groomPass(ctx: SlotCtx, project: string): Promise<void> {
  const calls = ctx.calls;
  if (calls === undefined) return groomSteps(ctx, project);
  // Its own time and read share: the verifier work of the pass cannot starve it.
  await calls.withOwnShare(calls.limits.groomMs, calls.limits.groomReads, () =>
    groomSteps(ctx, project),
  );
}

/** What the pick read: the rank keys, the focus epic, the card's parent and its sub-issues, and the project it groomed for. */
const pickEvidence = (
  open: OpenConnection,
  card: TrackerCardDetail,
  sha: string,
  project: string,
) => ({
  project,
  rank_keys: (open.rankKeys ?? []).join(","),
  sha,
  focus_epic: (open.focusEpics ?? []).join(","),
  parent: card.parent ?? "",
  sub_issues: false,
});

async function groomSteps(ctx: SlotCtx, project: string): Promise<void> {
  if (ctx.groom === undefined) return;
  // Without systemd (not Linux) the groom starts nothing. A test ctx with no units reads and picks only.
  if (ctx.groomUnits !== undefined && !unitsReady(ctx.groomUnits)) return;
  const open = connectionOf(ctx, project);
  if (open === null) return;
  const stored = readGroom(ctx.store, project);
  if (await groomRepairFirst(ctx, open, project, stored)) return;
  // A stored groom resumes before any new candidate is picked.
  if (stored !== null && stored.status === "open") {
    await run(ctx, open, project, stored);
    return;
  }
  // A card whose spec review blocker asks for an edit is repaired first, whatever the ready count.
  const repair = await repairPick(ctx, open, project);
  if (repair !== null) {
    const { card, blocker } = repair;
    const started = freshGroom(ctx, open, project, card, "write", "repair");
    started.findings = [blocker.detail, blocker.remedy].filter((t) => t.trim() !== "").join("\n");
    save(ctx, started);
    step(ctx, started, "pick", {
      ...pickEvidence(open, card, started.sha, project),
      source: "repair",
      blocker: blocker.id,
    });
    await run(ctx, open, project, started);
    return;
  }
  // A Backlog or Todo card with a failed review of its current text is corrected, whatever the ready count.
  const failed = await failedPick(ctx, open, project);
  if (failed !== null) {
    const started = freshGroom(ctx, open, project, failed.card, "write", "failed");
    started.findings = failed.findings;
    save(ctx, started);
    step(ctx, started, "pick", {
      ...pickEvidence(open, failed.card, started.sha, project),
      source: "failed",
      blocker: 0,
    });
    await run(ctx, open, project, started);
    return;
  }
  if (await groomTodo(ctx, open, project)) return;
  await groomBacklog(ctx, open, project);
}

/**
 * The review of a Todo card that has no review result of its current text, whatever the ready
 * floor: the person already asked for the start. Same checks as the Backlog pick. True when a
 * groom started.
 */
async function groomTodo(ctx: SlotCtx, open: OpenConnection, project: string): Promise<boolean> {
  const cache = { store: ctx.store, clock: ctx.life.clock };
  const ready = await listCards(cache, open, true);
  if (!ready.ok) return false;
  const readiness = await startableCount(ctx, open, ready.value);
  if (readiness === null) return false;
  const picked = await pick(ctx, open, readiness.unreviewed);
  if (picked === null) return false;
  const started = freshGroom(ctx, open, project, picked.card, "review", "todo");
  save(ctx, started);
  step(ctx, started, "pick", {
    ...pickEvidence(open, picked.card, started.sha, project),
    source: "todo",
    blocker: 0,
  });
  await run(ctx, open, project, started);
  return true;
}

/** The review of a Backlog card when the ready count is below the floor. */
async function groomBacklog(ctx: SlotCtx, open: OpenConnection, project: string): Promise<void> {
  const floor = ctx.config.tick?.ready_floor ?? DEFAULT_READY_FLOOR;
  if (floor <= 0) return;
  const cache = { store: ctx.store, clock: ctx.life.clock };
  const ready = await listCards(cache, open, true);
  if (!ready.ok) return;
  const readiness = await startableCount(ctx, open, ready.value);
  if (readiness === null || readiness.count >= floor) return;
  const backlog = await listBacklog(cache, open, undefined, false, undefined, true);
  if (!backlog.ok) return;
  const picked = await pick(ctx, open, backlog.value);
  if (picked === null) return;
  const card = picked.card;
  const started = freshGroom(ctx, open, project, card, "review", "backlog");
  save(ctx, started);
  step(ctx, started, "pick", {
    ...pickEvidence(open, card, started.sha, project),
    source: "backlog",
    blocker: 0,
  });
  await run(ctx, open, project, started);
}

/**
 * The repair card of a red main is groomed before any other card, at the floor too. A stored groom
 * of the repair card resumes; the groom of another card ends with no message and no exit record, so
 * that card can be picked again later. True when this pass did the groom work.
 */
async function groomRepairFirst(
  ctx: SlotCtx,
  open: OpenConnection,
  project: string,
  stored: GroomState | null,
): Promise<boolean> {
  const repairCard = await repairGroomPick(ctx, open);
  if (repairCard === null) return false;
  if (stored !== null && stored.status === "open") {
    if (sameCard(stored.card, repairCard.id)) {
      await run(ctx, open, project, stored);
      return true;
    }
    end(ctx, stored, "a repair card of a red main is groomed first");
  }
  const started = freshGroom(ctx, open, project, repairCard, "review", "backlog");
  save(ctx, started);
  step(ctx, started, "pick", {
    ...pickEvidence(open, repairCard, started.sha, project),
    source: "repair-card",
    blocker: 0,
  });
  await run(ctx, open, project, started);
  return true;
}

/**
 * The open repair card of the project that the groom may pick: it is in the Backlog and passes
 * the same checks as any card, except the milestone test. Null when the project has none.
 */
async function repairGroomPick(
  ctx: SlotCtx,
  open: OpenConnection,
): Promise<TrackerCardDetail | null> {
  const repairs = repairCardsOf(ctx.store, open);
  if (repairs.size === 0) return null;
  const backlog = await listBacklog(
    { store: ctx.store, clock: ctx.life.clock },
    open,
    undefined,
    false,
    undefined,
    true,
  );
  if (!backlog.ok) return null;
  const picked = await pick(
    ctx,
    withRepairCards(ctx.store, open),
    backlog.value.filter((c) => repairs.has(c.id)),
  );
  return picked === null ? null : picked.card;
}

/** The stored state of a groom that starts now on `card`, at `phase`. */
function freshGroom(
  ctx: SlotCtx,
  open: OpenConnection,
  project: string,
  card: TrackerCardDetail,
  phase: GroomState["phase"],
  origin: GroomState["origin"],
): GroomState {
  return {
    project,
    card: card.id,
    sha: sha256(card.description),
    started_at: ctx.life.clock.now(),
    writer_rounds: 0,
    failures: 0,
    changes: 0,
    reviews: 0,
    writers: 0,
    classifies: 0,
    input_tokens: 0,
    output_tokens: 0,
    cost_usd: 0,
    status: "open",
    phase,
    findings: "",
    origin,
    discarded: "",
    todo: observedOf(open, card.state) === "todo",
    card_key: keyIn(open, card.id),
  };
}

/**
 * The card of the first repairable blocker whose card is in the Backlog or Todo, has no Engineer
 * session and has no exit record of its current text, with that blocker. Null when none is, or
 * when the read quota ends first (the next tick walks again).
 */
async function repairPick(
  ctx: SlotCtx,
  open: OpenConnection,
  project: string,
): Promise<{ card: TrackerCardDetail; blocker: BlockerRow } | null> {
  try {
    const standIn = standInAddresses(ctx.config);
    for (const b of ctx.store.listBlockers()) {
      if (!repairable(b, project, standIn) || !ctx.store.inScope(b.card)) continue;
      if (ctx.store.newestEngineerSession(b.card) !== null) continue;
      if (ctx.store.specPassed(specKey(ctx, open, b.card))) continue;
      const card = await repairCard(ctx, open, b);
      if (card !== null) return { card, blocker: b };
    }
    return null;
  } catch (error) {
    if (error instanceof Error && error.name === "TickDeferred") return null;
    throw error;
  }
}

/** The most characters of review findings that a writer gets. */
const FINDINGS_MAX = 6000;

/** The finding lines of a stored review reply; the whole reply when it has none. */
function findingsOf(reply: string): string {
  const lines = reply.split("\n").filter((l) => /^- \[/.test(l));
  return (lines.length > 0 ? lines.join("\n") : reply).slice(0, FINDINGS_MAX);
}

/** The card and the findings of its failed review when the card meets every condition of the pick, else null. */
async function failedCard(
  ctx: SlotCtx,
  open: OpenConnection,
  project: string,
  id: string,
): Promise<{ card: TrackerCardDetail; findings: string } | null> {
  // The stored state and the store come first, so a card with no failed review costs no read.
  const key = keyIn(open, id);
  if (ctx.store.cardState(key)?.substate !== "spec-failed") return null;
  if (!ctx.store.inScope(key) || ctx.store.newestEngineerSession(key) !== null) return null;
  if (isParked(ctx.store, key, open.devdProject, ctx.config) || handedOver(ctx.store, key))
    return null;
  const read = await readCard(open, trackerIdOf(id));
  if (!read.ok) return null;
  const stage = observedOf(open, read.value.state);
  if (stage !== "backlog" && stage !== "todo") return null;
  if (hasHoldHeading(read.value.description)) return null;
  // The text just read is the current text; a tracker edit moves the stored state first.
  ctx.store.saveCardText({
    card_id: key,
    connection: open.name,
    title: read.value.title,
    description: read.value.description,
    saved_at: ctx.life.clock.now(),
  });
  if (!specFailedNow(ctx, open.devdProject ?? null, key)) return null;
  if (specSeriesCapped(ctx.store, ctx.config, project, key)) return null;
  // The failed review of the current text; an older PASS of an earlier text does not hide it.
  const sha = sha256(read.value.description);
  const last = ctx.store
    .specReviewsForCard(key)
    .findLast((r) => r.verdict === "FAIL" && r.draft_sha256 === sha);
  return last === undefined ? null : { card: read.value, findings: findingsOf(last.reply) };
}

/**
 * The first Backlog or Todo card whose current text has a failed spec review that the groom did
 * not make: in the scope of `owns`, no Engineer session, not parked, no Hold heading, a review
 * series below its cap, and not handed to the tech lead since its last PASS. Null when none is,
 * or when the read quota ends first (the next tick walks again).
 */
async function failedPick(
  ctx: SlotCtx,
  open: OpenConnection,
  project: string,
): Promise<{ card: TrackerCardDetail; findings: string } | null> {
  const cache = { store: ctx.store, clock: ctx.life.clock };
  try {
    const todo = await listCards(cache, open, true);
    const backlog = await listBacklog(cache, open, undefined, false, undefined, true);
    const views = [...(todo.ok ? todo.value : []), ...(backlog.ok ? backlog.value : [])];
    for (const c of views) {
      const picked = await failedCard(ctx, open, project, c.id);
      if (picked !== null) return picked;
    }
    return null;
  } catch (error) {
    if (error instanceof Error && error.name === "TickDeferred") return null;
    throw error;
  }
}

/** The card of a blocker when it is in the Backlog or Todo and its current text has no exit record. */
async function repairCard(
  ctx: SlotCtx,
  open: OpenConnection,
  b: BlockerRow,
): Promise<TrackerCardDetail | null> {
  const read = await readCard(open, trackerIdOf(b.card));
  if (!read.ok) return null;
  const stage = observedOf(open, read.value.state);
  if (stage !== "backlog" && stage !== "todo") return null;
  const sha = sha256(read.value.description);
  return exitedFor(ctx.store, read.value.id, sha, stateSeq(ctx, open, read.value.id))
    ? null
    : read.value;
}

/** The open milestones of one tracker project, first is first in order, and the current one. */
type ProjectMilestones = {
  readonly names: readonly string[];
  readonly current: string | undefined;
};
const LAST = 1e9;
type MilestoneCache = Map<string, ProjectMilestones | null>;

/** The open milestones of a tracker project and its current one, as the spawn path reads them; read once for each project. */
async function milestonesOf(
  open: OpenConnection,
  cache: MilestoneCache,
  projectId: string,
  name: string | null,
): Promise<ProjectMilestones | null> {
  if (cache.has(projectId)) return cache.get(projectId) ?? null;
  const milestones = await open.tracker.openMilestones(projectId);
  const names = milestones.ok ? milestones.value.map((m) => m.name) : null;
  const read =
    names === null
      ? null
      : {
          names,
          current: (name === open.project ? open.currentMilestone : undefined) ?? names[0],
        };
  cache.set(projectId, read);
  return read;
}

/**
 * The Backlog cards in the order of the walk: the repair card, then, with a milestone set, the cards in the order of the set; else the cards of the current
 * milestone of their project, then the other cards with a milestone by milestone order, then the
 * cards with none. Inside each group the order of `listBacklog` stays. A step focus keeps the order.
 */
async function walkOrder(
  open: OpenConnection,
  backlog: readonly CardView[],
  cache: MilestoneCache,
  set: readonly string[],
): Promise<readonly CardView[]> {
  if (open.focusEpics !== undefined) return backlog;
  if (set.length > 0) {
    const at = (c: CardView): number =>
      open.repairCards?.has(c.id) === true
        ? -1
        : set.findIndex((m) => milestoneMatches(c.milestone, m));
    return backlog
      .map((c, i) => ({ c, i, at: at(c) }))
      .sort((x, y) => (x.at < 0 ? LAST : x.at) - (y.at < 0 ? LAST : y.at) || x.i - y.i)
      .map((x) => x.c);
  }
  const ids = await projectIdsOf(open, backlog);
  const places = new Map<string, number>();
  for (const c of backlog) {
    const id = c.project === null ? undefined : ids.get(c.project);
    const info = id === undefined ? null : await milestonesOf(open, cache, id, c.project);
    places.set(c.id, placeOf(open, c, info));
  }
  return backlog
    .map((c, i) => ({ c, i, at: places.get(c.id) ?? LAST }))
    .sort((x, y) => x.at - y.at || x.i - y.i)
    .map((x) => x.c);
}

/** The tracker project id of each project name that the cards carry. */
async function projectIdsOf(
  open: OpenConnection,
  cards: readonly CardView[],
): Promise<Map<string, string>> {
  const names = new Set(cards.flatMap((c) => (c.project === null ? [] : [c.project])));
  const ids = new Map<string, string>();
  if (names.size === 0) return ids;
  const projects = await open.tracker.projects();
  for (const p of projects.ok ? projects.value : []) if (names.has(p.name)) ids.set(p.name, p.id);
  return ids;
}

/** The group of a card in the walk: the repair card, the current milestone, a later milestone, one that is not open, none. */
function placeOf(open: OpenConnection, c: CardView, info: ProjectMilestones | null): number {
  if (open.repairCards?.has(c.id) === true) return -1;
  if (c.milestone === null) return LAST;
  if (info?.current === c.milestone) return 0;
  const at = info?.names.indexOf(c.milestone) ?? -1;
  return at < 0 ? LAST - 1 : 1 + at;
}

/**
 * The card to groom: the first of the eligible Backlog cards of the current milestone, in the
 * order of the spawn path (`orderReady` with `rank.keys`, which `listBacklog` already applies).
 * A card is eligible when it is not parked, has no open dependency, no Hold heading, no failed
 * review of its current text and no exit record of its current text. Cards are read one at a
 * time in that order and the walk stops at the first eligible one, so a long backlog does not
 * use up the read quota of the pass. Null when none is, or when the quota ends before one is
 * found (the next tick walks again). A card with sub-issues is never picked, and a failed sub-issue read ends the walk (the next tick reads again).
 */
async function pick(
  ctx: SlotCtx,
  open: OpenConnection,
  backlog: readonly CardView[],
): Promise<{ card: TrackerCardDetail } | null> {
  const current: MilestoneCache = new Map();
  try {
    for (const c of await walkOrder(open, backlog, current, milestoneSetOf(ctx.store, open))) {
      const found = await candidate(ctx, open, c, current);
      if (found === "stop") return null;
      if (found !== "skip") return { card: found };
    }
    return null;
  } catch (error) {
    if (error instanceof Error && error.name === "TickDeferred") return null;
    throw error;
  }
}

/**
 * One Backlog card of the walk: the card when it is eligible and has no sub-issue, "skip" for the
 * next card, "stop" when the sub-issue read failed (a parent card carries no work of its own, so
 * nothing is picked in its place; the next tick reads again).
 */
async function candidate(
  ctx: SlotCtx,
  open: OpenConnection,
  c: CardView,
  current: MilestoneCache,
): Promise<TrackerCardDetail | "skip" | "stop"> {
  if (isParked(ctx.store, c.id, open.devdProject, ctx.config)) return "skip";
  const { members } = await schedulingMembers(ctx, open, [c]);
  if (members.length === 0) return "skip";
  const read = await schedulingCard(ctx, open, c.id);
  if (!read.ok || !(await eligible(ctx, open, read.value, current))) return "skip";
  const sub = await open.tracker.hasSubIssues(trackerId(c.id));
  if (!sub.ok) return "stop";
  return sub.value ? "skip" : read.value;
}

/** The number of the stored state of the card under its key; -1 when none is stored. */
const stateSeq = (ctx: SlotCtx, open: OpenConnection, id: string): number =>
  ctx.store.cardState(keyIn(open, id))?.seq ?? -1;

/**
 * True when the milestone test of the pick holds for the card. A step focus alone says which cards
 * may be picked, and the repair card of a red main is outside the test. With a milestone set, a
 * card of any milestone in the set holds and no other. Else the card is in the current milestone;
 * a card with no milestone comes after the last one and waits while the project has an open one.
 */
async function inMilestone(
  ctx: SlotCtx,
  open: OpenConnection,
  d: TrackerCardDetail,
  current: MilestoneCache,
): Promise<boolean> {
  if (open.focusEpics !== undefined || open.repairCards?.has(d.id) === true) return true;
  const set = milestoneSetOf(ctx.store, open);
  if (set.length > 0) return set.some((m) => milestoneMatches(d.milestone, m));
  if (d.projectId === null) return false;
  const info = await milestonesOf(open, current, d.projectId, d.project);
  if (info === null) return false;
  return d.milestone === null ? info.names.length === 0 : info.current === d.milestone;
}

/** True when the card is in the current milestone (not tested with a step focus) and has no hold, failed review or exit record. */
async function eligible(
  ctx: SlotCtx,
  open: OpenConnection,
  d: TrackerCardDetail,
  current: MilestoneCache,
): Promise<boolean> {
  if (!(await inMilestone(ctx, open, d, current))) return false;
  if (backlogHold(ctx, open, d.id, d, () => new Set()) !== null) return false;
  // A card that devd handed over and whose text failed a review again is left until a review passes.
  if (
    ctx.store.cardState(keyIn(open, d.id))?.substate === "spec-failed" &&
    handedOver(ctx.store, keyIn(open, d.id))
  )
    return false;
  return !exitedFor(ctx.store, d.id, sha256(d.description), stateSeq(ctx, open, d.id));
}

/** One pass of a stored groom: ends it when it is too old, else starts or collects one unit. */
async function run(
  ctx: SlotCtx,
  open: OpenConnection,
  project: string,
  s: GroomState,
): Promise<void> {
  const card = trackerId(s.card);
  if (s.phase === "write") {
    const reason = endedReason(ctx, open, s.card);
    if (reason !== null) return end(ctx, s, reason);
  }
  // A finished unit that met a usage limit is collected first: that restarts the age.
  if (ctx.life.clock.now() - s.started_at >= GROOM_MAX_AGE_MS && !limitedWaiting(ctx, project, s)) {
    const read = await readCard(open, card);
    exit(
      ctx,
      s,
      "spec-cap",
      read.ok ? sha256(read.value.description) : s.sha,
      "the groom is older than 1 hour",
    );
    return;
  }
  await advance(ctx, open, project, card, s);
}

/** True when the unit of the groom's phase left a result that met a usage limit. */
function limitedWaiting(ctx: SlotCtx, project: string, s: GroomState): boolean {
  const unit =
    s.phase === "write"
      ? unitName(project, s.card, s.sha, "write", s.writer_rounds + 1)
      : unitName(project, s.card, s.sha, "review", s.writer_rounds);
  const found = readResult(groomDir(ctx.env, unit));
  return found !== "none" && found !== "bad" && !found.ok && found.limited === true;
}

/** Why a repair groom has no work left: the card text passed its spec review, or an Engineer has the card. */
function endedReason(ctx: SlotCtx, open: OpenConnection, card: string): string | null {
  if (ctx.store.specPassed(specKey(ctx, open, card))) return "the card text passed its spec review";
  if (ctx.store.newestEngineerSession(card) !== null) return "the card has an Engineer session";
  return null;
}

/**
 * Ends a groom whose reason has gone. It sends no message, stores no exit and does not change the
 * card text. A writer unit that still runs ends by itself; its result is never applied.
 */
function end(ctx: Pick<SlotCtx, "store">, s: GroomState, reason: string): void {
  ctx.store.atomically(() => {
    step(ctx, s, "ended", { reason });
    s.status = "closed";
    save(ctx, s);
    recordSpend(ctx.store, s, "ended");
  });
}

/** Ends the groom of a card whose reason has gone: the repair step uses it for a card main made needless. */
export const endGroom = end;

/** One failure of the groom: the next tick retries it; the third failure is exit (c). */
function fail(ctx: SlotCtx, s: GroomState, sha: string, why: string): void {
  s.failures++;
  if (s.failures >= GROOM_FAILURES) exit(ctx, s, "spec-cap", sha, why);
  else save(ctx, s);
}

const removeDir = (dir: string): void => rmSync(dir, { recursive: true, force: true });

/** True when a step of this unit is stored: its result was applied before. */
function applied(ctx: SlotCtx, s: GroomState, unit: string, dir: string): boolean {
  // The launch id tells this launch of the key from an earlier one that a failure removed.
  const claim = launchId(dir);
  return ctx.store
    .eventsWithKey("groom.step", `groom-step:${s.card}`)
    .some((e) => e.data.unit === unit && e.data.claim === claim);
}

/**
 * The result of the unit in `dir`, or null when the pass must wait or the unit failed. A unit
 * that is not live (not an unknown state), whose claim is 60 s old or older and that left no
 * result is one failure. A result with `ok: false`, or one that does not parse, is one failure,
 * unless it is `limited`: that unit is removed, the groom's age restarts and no failure is added.
 */
function collect(
  ctx: SlotCtx,
  s: GroomState,
  unit: string,
  dir: string,
  sha: string,
  tried = false,
): UnitDone | null {
  // A writer call that fails is a try, as one whose output is discarded.
  const failed = (why: string): void => {
    if (tried) s.writer_rounds++;
    fail(ctx, s, sha, why);
  };
  let found = readResult(dir);
  if (found === "none") {
    if (ctx.groomUnits?.active(unit) !== "dead") return null;
    if (ctx.life.clock.now() - claimedAt(dir) < CLAIM_GRACE_MS) return null;
    // A result may have been written between the first read and the state query.
    found = readResult(dir);
    if (found === "none") {
      failed("the unit ended without a result");
      removeDir(dir);
      return null;
    }
  }
  if (found !== "bad" && !found.ok && found.limited === true) {
    // A usage limit is a wait: no failure, no writer round, and the age counts from this call.
    s.started_at = ctx.life.clock.now();
    save(ctx, s);
    removeDir(dir);
    return null;
  }
  if (found === "bad" || !found.ok) {
    failed(found === "bad" ? "the unit result could not be read" : found.reason);
    removeDir(dir);
    return null;
  }
  return found;
}

async function advance(
  ctx: SlotCtx,
  open: OpenConnection,
  project: string,
  card: LinearId,
  s: GroomState,
): Promise<void> {
  const read = await readCard(open, card);
  if (!read.ok) return fail(ctx, s, s.sha, "the card could not be read");
  const text = read.value.description;
  const sha = sha256(text);
  if (s.phase === "write") return write(ctx, open, project, card, s, read.value);
  // The text is what a later reviewer sees; a change by someone else is reviewed as new text.
  s.sha = sha;
  // A PASS of this exact text whose move was deferred is not reviewed again. Only steps since the
  // pick of this groom count: the PASS of an earlier groom gives no right to a move now.
  const steps = ctx.store.eventsWithKey("groom.step", `groom-step:${s.card}`);
  const passed = steps
    .slice(steps.map((e) => e.data.step).lastIndexOf("pick") + 1)
    .filter((e) => e.data.step === "review" || e.data.step === "move")
    .at(-1);
  if (passed?.data.step === "review" && passed.data.verdict === "PASS" && passed.data.sha === sha)
    return afterPass(ctx, open, card, s, sha);
  const unit = unitName(project, s.card, sha, "review", s.writer_rounds);
  const dir = groomDir(ctx.env, unit);
  if (!existsSync(dir)) {
    // The text of a repair card that devd filed has its spec PASS already: it is not reviewed.
    const state = ctx.store.cardState(specKey(ctx, open, s.card));
    if (
      repairCardsOf(ctx.store, open).has(s.card) &&
      state !== null &&
      ctx.store.specPassed(specKey(ctx, open, s.card)) &&
      state.text_sha === textSha(read.value.title, text)
    )
      return afterPass(ctx, open, card, s, sha);
    launchUnit(ctx, unit, "review", {
      project,
      card: keyIn(open, s.card),
      phase: "review",
      findings: "",
    });
    return;
  }
  const done = collect(ctx, s, unit, dir, sha);
  if (done?.phase !== "review") return;
  await applyReview(ctx, open, card, s, { unit, dir, sha }, done);
}

/** Applies the result of a review unit once, and promotes a PASS. */
async function applyReview(
  ctx: SlotCtx,
  open: OpenConnection,
  card: LinearId,
  s: GroomState,
  at: { unit: string; dir: string; sha: string },
  res: ReviewDone,
): Promise<void> {
  const { review } = res;
  const { sha } = at;
  if (applied(ctx, s, at.unit, at.dir)) return removeDir(at.dir);
  if (review.kind === "capped") {
    exit(ctx, s, "spec-cap", sha, "the spec review series is at its cap");
    return removeDir(at.dir);
  }
  // A review of text that is no longer the card text is not applied; the new text is reviewed.
  if (review.sha !== sha) return removeDir(at.dir);
  ctx.store.atomically(() => {
    s.reviews++;
    s.input_tokens += review.tokens?.input ?? 0;
    s.output_tokens += review.tokens?.output ?? 0;
    s.cost_usd += review.cost ?? 0;
    step(ctx, s, "review", {
      verdict: review.kind,
      round: review.round,
      sha: review.sha,
      input_tokens: review.tokens?.input ?? 0,
      output_tokens: review.tokens?.output ?? 0,
      cost_usd: review.cost ?? 0,
      unit: at.unit,
      claim: launchId(at.dir),
    });
    if (review.kind === "PASS") return save(ctx, s);
    if (s.writer_rounds >= GROOM_WRITER_ROUNDS)
      return exit(
        ctx,
        s,
        "spec-cap",
        sha,
        `the third writer round failed review. Findings: ${review.findings}`,
      );
    s.phase = "write";
    s.findings = review.findings;
    save(ctx, s);
  });
  removeDir(at.dir);
  if (review.kind === "PASS") await afterPass(ctx, open, card, s, review.sha);
}

/**
 * After a PASS: a card that the groom picked from the Backlog, or that was in Todo before the edit
 * sent it to the Backlog, is moved to Todo. A corrected Backlog card keeps its stage; the pick or
 * the tech lead moves it.
 */
async function afterPass(
  ctx: SlotCtx,
  open: OpenConnection,
  card: LinearId,
  s: GroomState,
  reviewedSha: string,
): Promise<void> {
  // A Todo card that passes stays in Todo (promote leaves it); one that admission or an edit
  // sent to the Backlog returns.
  if (s.origin === "backlog" || s.todo || s.writers === 0)
    return promote(ctx, open, card, s, reviewedSha);
  step(ctx, s, "kept", { sha: reviewedSha });
  s.status = "closed";
  save(ctx, s);
  recordSpend(ctx.store, s, "corrected");
}

/** Moves a PASS card to Todo when its stored text still is the text that passed. */
async function promote(
  ctx: SlotCtx,
  open: OpenConnection,
  card: LinearId,
  s: GroomState,
  reviewedSha: string,
): Promise<void> {
  const cache = { store: ctx.store, clock: ctx.life.clock };
  const now = await readCard(open, card);
  if (!now.ok) return fail(ctx, s, reviewedSha, "the card could not be read");
  if (sha256(now.value.description) !== reviewedSha) return dropped(ctx, s, now.value.description);
  // The one rule of a start: the groom does not move a card that admission would send back.
  const key = keyIn(open, s.card);
  const state = stateSeq(ctx, open, s.card);
  const refusal = admissionRefusalOf(ctx.store, ctx.config, s.project, key);
  if (refusal !== null) {
    const line = refusal.detail.split("\n")[0] ?? refusal.detail;
    return exit(ctx, s, "refused", reviewedSha, `${refusal.code}: ${line}`, state);
  }
  // The text is read again right before the status write; the tracker has no conditional write.
  const changed: { text: string | null; started: boolean } = { text: null, started: false };
  const moved = await moveStage(cache, open, card, "todo", "groom", {
    force: true,
    guard: async () => {
      const late = await readCard(open, card);
      if (!late.ok) return "the card could not be read before the move";
      // An Engineer may have started the card during the review: the groom leaves it where it is.
      // A card that never left the backlog has no stored stage yet, so only a stored stage counts.
      if (ctx.store.cardStageLabel(key) !== null && ctx.store.cardStage(key) !== "backlog") {
        changed.started = true;
        return "the card left the backlog after the review";
      }
      if (sha256(late.value.description) === reviewedSha) return null;
      changed.text = late.value.description;
      return "the card text changed after the review";
    },
  });
  if (changed.started) {
    s.status = "closed";
    save(ctx, s);
    return;
  }
  if (changed.text !== null) return dropped(ctx, s, changed.text);
  if (moved.failure !== null) return fail(ctx, s, reviewedSha, "the move to Todo failed");
  // A change that landed while the write was in flight: the card goes back to the backlog.
  const after = await readCard(open, card);
  if (after.ok && sha256(after.value.description) !== reviewedSha) {
    const back = await moveToBacklog(cache, open, card, "groom");
    if (!back.ok) return fail(ctx, s, reviewedSha, "the card could not be returned to the backlog");
    return dropped(ctx, s, after.value.description);
  }
  // The key and the state number tell a later check which card and which state the move had.
  step(ctx, s, "move", { to: "Todo", sha: reviewedSha, key, state });
  s.status = "closed";
  save(ctx, s);
  recordSpend(ctx.store, s, "promoted");
  return;
}

/** The PASS no longer holds: the text changed. The card is reviewed again; the second change is exit (c). */
async function dropped(ctx: SlotCtx, s: GroomState, text: string): Promise<void> {
  s.changes++;
  s.sha = sha256(text);
  if (s.changes >= GROOM_TEXT_CHANGES) {
    exit(ctx, s, "spec-cap", s.sha, "the card text changed twice between a review and its move");
    return;
  }
  s.phase = "review";
  save(ctx, s);
  return;
}

/** Starts the writer unit of a round, or ends the groom when a limit or an owner decision stops it. */
function startWriter(
  ctx: SlotCtx,
  s: GroomState,
  project: string,
  unit: string,
  current: TrackerCardDetail,
): void {
  const sha = sha256(current.description);
  if (s.input_tokens >= GROOM_INPUT_TOKEN_LIMIT) {
    exit(ctx, s, "token-limit", sha, `the groom used ${s.input_tokens} input tokens`);
    return;
  }
  const ownerOpen = parseOpenDecisions(current.description).lines.some((o) => o.who === "owner");
  if (s.origin === "failed" && ownerOpen) {
    exit(ctx, s, "owner-decision", sha, "the card has an open decision of the owner");
    return;
  }
  launchUnit(ctx, unit, "write", {
    project,
    card: s.card,
    phase: "write",
    findings: s.findings,
    title: current.title,
    text: current.description,
    // Each failed review has its kinds read first; a retry after a discarded output of it does not.
    ...(s.discarded === "" ? { classify: true } : {}),
    ...(s.discarded === "" ? {} : { discarded: s.discarded }),
  });
}

type TitleText = { readonly title: string; readonly text: string };
const sameTitleText = (a: TitleText, b: TitleText): boolean =>
  a.title === b.title && a.text === b.text;

/** Saves the text of a passed writer round through the card edit path; the saved text, or null when it failed. */
async function saveEdit(
  ctx: SlotCtx,
  open: OpenConnection,
  card: LinearId,
  current: TrackerCardDetail,
  after: TitleText,
): Promise<string | null> {
  const cache = { store: ctx.store, clock: ctx.life.clock };
  const edited = await editCard(cache, open, card, {
    ...(after.title === current.title ? {} : { title: after.title }),
    description: after.text,
  });
  if (!edited.ok) return null;
  recordCardEdit(
    ctx.store,
    keyIn(open, card),
    { title: edited.value.card.title, description: edited.value.description },
    edited.value.before,
    { actor: "devd", session: "", command: "groom" },
  );
  return edited.value.description;
}

/** Ends the groom on a finding that only the owner or a split can settle: no writer call was made. */
function handOverKinds(
  ctx: SlotCtx,
  s: GroomState,
  sha: string,
  unit: string,
  dir: string,
  done: {
    readonly kinds?: { readonly twoGoals: boolean; readonly goalQuestion: boolean } | undefined;
    readonly classifies?: number | undefined;
    readonly usage?: Usage | undefined;
  },
): void {
  const kind: GroomExit = done.kinds?.twoGoals === true ? "split" : "goal-question";
  ctx.store.atomically(() => {
    s.classifies += done.classifies ?? 0;
    spend(s, done.usage);
    step(ctx, s, "classify", {
      two_goals: done.kinds?.twoGoals === true,
      goal_question: done.kinds?.goalQuestion === true,
      input_tokens: done.usage?.input_tokens ?? 0,
      output_tokens: done.usage?.output_tokens ?? 0,
      cost_usd: done.usage?.cost_usd ?? 0,
      unit,
      claim: launchId(dir),
    });
    exit(ctx, s, kind, sha, s.findings);
  });
}

/** After a discarded output: a goal change or the last round ends the groom; else the reason goes to the next writer call. */
function discardRound(
  ctx: SlotCtx,
  s: GroomState,
  sha: string,
  refusal: string,
  goalChange: boolean,
): void {
  if (goalChange) {
    exit(ctx, s, "goal-change", sha, refusal);
    return;
  }
  if (s.writer_rounds >= GROOM_WRITER_ROUNDS) {
    exit(ctx, s, "spec-cap", sha, `the edit was discarded: ${refusal}. Findings: ${s.findings}`);
    return;
  }
  s.discarded = refusal;
  save(ctx, s);
}

/** Ends the groom when the card text changed while the writer ran; the new text stays. */
function staleRound(ctx: SlotCtx, s: GroomState, sha: string, unit: string, dir: string): void {
  s.writer_rounds++;
  step(ctx, s, "stale", { sha, unit, claim: launchId(dir) });
  end(ctx, s, "the card text changed while the writer ran");
}

/** One writer round: starts the writer unit, or collects its result and saves the text that passes the checks. */
async function write(
  ctx: SlotCtx,
  open: OpenConnection,
  project: string,
  card: LinearId,
  s: GroomState,
  current: TrackerCardDetail,
): Promise<void> {
  const sha = sha256(current.description);
  if (s.writer_rounds >= GROOM_WRITER_ROUNDS) {
    exit(ctx, s, "spec-cap", sha, "the writer rounds are used");
    return;
  }
  // The key holds the text sha of the review, so an edit by a person while the unit runs
  // does not start a second writer: the result is read against the tracker text instead.
  const unit = unitName(project, s.card, s.sha, "write", s.writer_rounds + 1);
  const dir = groomDir(ctx.env, unit);
  if (!existsSync(dir)) {
    startWriter(ctx, s, project, unit, current);
    return;
  }
  const done = collect(ctx, s, unit, dir, sha, true);
  if (done?.phase !== "write") return;
  if (applied(ctx, s, unit, dir)) return removeDir(dir);
  const input = readInput(dir);
  const before = { title: input.title ?? "", text: input.text ?? "" };
  // A part that the writer changed and no finding names goes back to its old text.
  const { after, found } = outputVerdict(s.findings, before, {
    title: done.title,
    text: done.text,
  });
  const now = { title: current.title, text: current.description };
  const counted = (): void => {
    s.writers++;
    s.classifies += done.classifies ?? 0;
    spend(s, done.usage);
  };
  if (done.kinds?.twoGoals === true || done.kinds?.goalQuestion === true) {
    handOverKinds(ctx, s, sha, unit, dir, done);
    return removeDir(dir);
  }
  // Someone edited the card while the unit ran: that text stays, nothing is saved (also not a
  // discarded output), and it is not corrected before a review of it fails. A card that equals the
  // output is a save that a crash left; it goes on.
  if (!sameTitleText(now, after) && !sameTitleText(now, before)) {
    ctx.store.atomically(() => {
      counted();
      staleRound(ctx, s, sha256(now.text), unit, dir);
    });
    return removeDir(dir);
  }
  // A correction of a stored failed review keeps the title, the goal and the parts of the owner.
  const refusal = found?.reason ?? null;
  const record = (check: string): void =>
    step(ctx, s, "write", {
      round: s.writer_rounds,
      input_text_sha: sha256(before.text),
      input_text: before.text,
      findings: s.findings,
      files: done.files.map((f) => ({ path: f.path, text: f.text })),
      output_text: after.text,
      check,
      input_tokens: done.usage?.input_tokens ?? 0,
      output_tokens: done.usage?.output_tokens ?? 0,
      cost_usd: done.usage?.cost_usd ?? 0,
      unit,
      claim: launchId(dir),
    });
  if (refusal !== null) {
    // A discarded edit counts as a round; the card keeps its text.
    ctx.store.atomically(() => {
      counted();
      s.writer_rounds++;
      record(refusal);
      discardRound(ctx, s, sha, refusal, found?.goal === true);
    });
    return removeDir(dir);
  }
  let saved = after.text;
  if (!sameTitleText(now, after)) {
    const text = await saveEdit(ctx, open, card, current, after);
    if (text === null) {
      ctx.store.atomically(() => {
        counted();
        s.writer_rounds++;
        fail(ctx, s, sha, "the edited text could not be saved");
      });
      return removeDir(dir);
    }
    saved = text;
  }
  // The edit may be saved already (a crash after it): the steps and the state follow in one write.
  ctx.store.atomically(() => {
    counted();
    s.writer_rounds++;
    record("passed");
    s.sha = sha256(saved);
    s.discarded = "";
    step(ctx, s, "save", { sha: s.sha, text: saved, unit, claim: launchId(dir) });
    s.phase = "review";
    s.findings = "";
    save(ctx, s);
  });
  removeDir(dir);
}

const EXIT_TEXT: Record<GroomExit, (card: string, detail: string) => string> = {
  split: (card, detail) =>
    `${card}: the spec review says this card holds two goals, so devd did not rewrite it. Split it into one card for each goal. Findings: ${detail}`,
  "goal-question": (card, detail) =>
    `${card}: a finding of the spec review is a question about the card's goal, so devd did not rewrite it. Answer it, then edit the card. Findings: ${detail}`,
  "goal-change": (card, detail) =>
    `${card}: a correction by devd would change the title or the goal (${detail}), so devd saved nothing. Edit the card yourself. devd corrects it again after a review of it passes.`,
  "owner-decision": (card, detail) =>
    `${card}: ${detail}, so devd did not rewrite it. Get the owner's answer, then edit the card. devd corrects it again after a review of it passes.`,
  "token-limit": (card, detail) =>
    `${card}: devd stopped its correction (${detail}). Edit the card yourself. devd corrects it again after a review of it passes.`,
  refused: (card, detail) =>
    `${card}: admission refuses this card, so devd did not move it to Todo (${detail}). devd reviews it again when its text or its stored state changes.`,
  "spec-cap": (card, detail) =>
    `${card}: devd could not fix this card text by itself (${detail}). The card stays in the backlog. Edit the card text in the tracker; devd reviews the new text by itself. If you may not edit card text, ask the owner for the edit and give the owner these findings.`,
};

/**
 * Ends the groom with exactly one record to the person who decides: the TL to split (a), the EM
 * for a question about the goal (b), the TL for the spec-cap decision (c). The record, the exit
 * event, the end of the groom and its spend event are stored in one step.
 */
function exit(
  ctx: SlotCtx,
  s: GroomState,
  kind: GroomExit,
  sha: string,
  detail: string,
  state: number | null = null,
): void {
  const text = EXIT_TEXT[kind](s.card, detail.slice(0, 600));
  ctx.store.atomically(() => {
    const message = ctx.store.addDevdMessage(
      kind === "refused"
        ? {
            kind: "groom-exit-tl",
            type: "message",
            from: "devd",
            to: `tl:${s.project}`,
            card_id: s.card,
            text,
          }
        : {
            kind: "groom-exit-tl",
            type: "ask",
            from: "devd",
            to: `tl:${s.project}`,
            card_id: s.card,
            text,
          },
    );
    recordExit(ctx.store, s.card, s.card_key ?? s.card, sha, kind, message, state);
    s.status = "closed";
    save(ctx, s);
    recordSpend(ctx.store, s, `exit:${kind}`);
  });
}
