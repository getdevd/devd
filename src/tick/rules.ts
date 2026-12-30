import { z } from "zod";
import { HQ_MACHINE, startWithoutTl } from "../core/config.ts";
import { CardId, cardRefSafe, engineerName, storedKey, verifierName } from "../core/ids.ts";
import { issueAllowlistRefusal, issueListed } from "../core/issue-allowlist.ts";
import { cardOwnerNeeds } from "../core/owner-need.ts";
import { configCommand } from "../core/refusal.ts";
import { evidenceApproval } from "../core/spec-evidence.ts";
import {
  type AutoResumeCause,
  capOf,
  type EventRow,
  type SessionRow,
  type Store,
} from "../core/store.ts";
import { closedForDevd } from "../flow/accept.ts";
import { isBoxFullReason } from "../remote/worker.ts";
import { readCardState } from "../sessions/admit.ts";
import { blockOf, capState, isRebaseConflict, REBASE_MESSAGE } from "../sessions/clear-blocks.ts";
import {
  autoResumeAllowed,
  type CardReads,
  describeLifecycleError,
  engineerCardHolds,
  launchSettingsRefusal,
  newCardReads,
  prepareResume,
  projectStopHolds,
  resumeSessionLocked,
  wakeForRowDetailed,
} from "../sessions/lifecycle.ts";
import { placeEngineer, takesEngineers } from "../sessions/place.ts";
import { neverLaunched } from "../sessions/ref.ts";
import {
  commentCard,
  type FocusRead,
  listCards,
  type OpenConnection,
  readCard,
} from "../trackers/cards.ts";
import { adoptLandedCards } from "./adopt-landed.ts";
import { openBlocker } from "./blocker.ts";
import { bunPin } from "./bun-pin.ts";
import { TickDeferred } from "./calls.ts";
import { capabilityPass } from "./capabilities.ts";
import { tellStaleReaders, unreadHolds } from "./card-rev.ts";
import { ciFailures } from "./ci-failure.ts";
import { stopContextLimit } from "./context-limit.ts";
import { deferredWake } from "./deferred-wake.ts";
import { runStagingDeploys } from "./deploy-run.ts";
import { diskUse } from "./disk-use.ts";
import { finishLanded } from "./done.ts";
import { stopIdleNoWork, stopLanded } from "./early-stop.ts";
import { exitCursorOf } from "./exit-cursor.ts";
import { deferredFirst, inLane } from "./fair.ts";
import {
  autoSpawnEnabled,
  cardEnded,
  cardInVerify,
  cardIsDone,
  cardLanded,
  checkTodoCards,
  closeoutHandoff,
  connectionOf,
  type FillExit,
  fillSlots,
  fillStranded,
  nudgeIdleEngineer,
  pickReason,
  readBoxes,
  startStoppedWorker,
  stopFinished,
  stopIdleEngineer,
  workerRoom,
} from "./finish.ts";
import { firstTurnExit, firstTurnExitLine } from "./first-turn-exit.ts";
import { focusSpentFlags } from "./focus-spent.ts";
import { groomPass } from "./groom.ts";
import { type HoldReason, holdResume } from "./hold-reason.ts";
import { landedNoVerifier } from "./landed-stuck.ts";
import { lastLine } from "./lines.ts";
import { loadUse } from "./load-use.ts";
import { machineHealth } from "./machine-health.ts";
import { launchMatrix, tellMatrixResults } from "./matrix.ts";
import { milestoneSetNotices } from "./milestone-set.ts";
import { openWaitStops, type WaitStop } from "./open-wait.ts";
import { orphanVms } from "./orphan-vms.ts";
import { holdOwnerNeeds } from "./owner-need.ts";
import { closeParents } from "./parent-closes.ts";
import { isParked, liftAfterParks, liftEndedParks } from "./park.ts";
import {
  budgetEnded,
  clearOnceError,
  type FlagWritten,
  heldStep,
  messageOf,
  recordAct,
  recordError,
  recordErrorOnce,
  recordFlag,
  type TickAction,
  type TickCtx,
  timed,
} from "./pass.ts";
import { remindProposals } from "./proposal.ts";
import { handOffVerifierEdits, recoverReviewed } from "./recover.ts";
import { refuseTodo } from "./refuse-todo.ts";
import { rehearsals } from "./rehearsal.ts";
import { syncRelease, tellReleaseDue } from "./release.ts";
import { releaseGate } from "./release-gate.ts";
import { resumeReleased } from "./released-resume.ts";
import { resumeCleared } from "./resume-cleared.ts";
import { roundSignal } from "./round-signal.ts";
import { rowNamedSession } from "./row-session.ts";
import {
  clearScopeHold,
  heldScope,
  reviewedPaths,
  scopeHoldTell,
  scopeMismatchLine,
  scopeOf,
  toldScope,
} from "./scope.ts";
import { cardSpendCap, dayCapHeld, stoppedByCardCap } from "./spend.ts";
import { staleCards } from "./stale.ts";
import { stalePrices } from "./stale-prices.ts";
import { parkExpiry } from "./stall.ts";
import { idleWork, stuckMilestone } from "./stuck.ts";
import { symptomPass } from "./symptom.ts";
import { restartGoneTl } from "./tl-restart.ts";
import { candidates, wakeIdleTl, wakeParentsWithMail, wakeReadyLow } from "./tl-wake.ts";
import {
  hqVerifierSlots,
  startRehearsalSession,
  stopRehearsal,
  verifyLanded,
} from "./verify-landed.ts";
import { runVerifyResets } from "./verify-reset.ts";
import { readLocal, readStop } from "./wait-condition.ts";
import { wakeClearedWaits } from "./wait-record.ts";
import { stopCleared, stopWaiting } from "./wait-stop.ts";
import { wakeWaitingEngineers } from "./waiting-wake.ts";
import { stopNoProgress } from "./watchdog.ts";

export { TICK_NOTICE_FORMS } from "./forms.ts";
export { downLine, noCloseoutLine, staleLine, stuckLine } from "./lines.ts";

const NO_REASON = "no reason recorded";
const UNREACHABLE_TICKS = 3;

export const blockedLine = (card: string, reason: string | null): string =>
  `${card} is blocked: ${reason ?? NO_REASON}`;

export const capLimitLine = (card: string, reason: string | null): string =>
  `${card} is at the review cap limit: ${reason ?? NO_REASON}; run devd review report --card ${card}`;

export const endedAgainLine = (card: string, how: string): string =>
  `${card} ended again after a resume (${how})`;

export const unreachableLine = (card: string, machine: string, error: string | null): string =>
  `${card} is unreachable on ${machine} for ${UNREACHABLE_TICKS} ticks: ${error ?? "no error recorded"}`;

const when = (ms: number | null): string => (ms === null ? "unknown" : new Date(ms).toISOString());

/** The notice of one unreachable episode: what devd read, and what it does not know. */
export const unreachableEpisodeLine = (row: SessionRow): string =>
  `${row.card_id ?? row.name} is unreachable on ${row.machine}: ${row.unreachable_error ?? "no error recorded"}; ` +
  `power state ${row.power_state ?? "unknown"}; last activity ${when(row.last_activity_at)}; ` +
  `unit ${row.liveness ?? "unknown"}; since ${when(row.unreachable_since)}`;

export function recordedMachinePower(
  store: Pick<Store, "getMachinePower">,
  machine: string | null,
): string {
  return machine === null ? "unknown" : (store.getMachinePower(machine)?.state ?? "unknown");
}

const crashMessage = (how: string): string =>
  `devd tick resumed you after ${how}. Continue where you stopped.`;

const capMessage = (card: string): string =>
  `The review cap for ${card} was raised. Fix the open findings, then run devd verify, devd review and devd ship. If you still have an open question, run devd stuck with it.`;

const Envelope = z.object({
  rows: z.array(z.record(z.string(), z.unknown())),
  exit_next: z.string().optional(),
  exit_batches: z.number().optional(),
});

type Row = Record<string, unknown>;

const text = (v: unknown): string | null => (typeof v === "string" ? v : null);

/** The error of a scan that exited non-zero: the scan target and the first line of its error text. */
function scanExitText(project: string, res: { exitCode: number; stderr: string }): string {
  const first = res.stderr.trim().split("\n")[0]?.trim() ?? "";
  const shown = first.length > 200 ? `${first.slice(0, 200)}...` : first;
  const note = shown === "" ? "no error text" : shown;
  return `scan exited ${res.exitCode} (devd scan --tl ${project}): ${note}`;
}

/** The scan rows of `project`, or null after a `scan` error. */
async function readRows(project: string, ctx: TickCtx): Promise<Row[] | null> {
  const fail = (error: string) => {
    recordError(ctx, project, null, "scan", error);
    return null;
  };
  let res: Awaited<ReturnType<TickCtx["seams"]["scan"]>>;
  const { cursor, carry } = exitCursorOf(ctx.store, project);
  try {
    res = await ctx.seams.scan(project, cursor, ctx.calls?.exitBatchesLeft ?? 3, carry);
  } catch (e) {
    return fail(messageOf(e));
  }
  if (res.exitCode !== 0) return fail(scanExitText(project, res));
  let json: unknown;
  try {
    json = JSON.parse(res.stdout);
  } catch {
    return fail("scan output is not JSON");
  }
  const parsed = Envelope.safeParse(json);
  if (!parsed.success) return fail("scan output is not an array of rows");
  ctx.calls?.useBatches(parsed.data.exit_batches ?? 0);
  if (parsed.data.exit_next !== undefined)
    ctx.calls?.exitReads.set(project, {
      next: parsed.data.exit_next,
      rows: parsed.data.rows.flatMap((r) => {
        const card = text(r.card_id);
        const machine = text(r.machine);
        return card === null || machine === null ? [] : [{ card, machine }];
      }),
    });
  return parsed.data.rows;
}

/** The id of the session's newest `tick.act` key: its newest exit, else `exit:none:<id>`. */
function exitKey(ctx: TickCtx, session: SessionRow): string {
  const last = ctx.store.latestExitOf(session.session_id);
  return last === null ? `exit:none:${session.session_id}` : `exit:${last.id}`;
}

/** The most act lookups one pass makes; a row that would pass it waits for the next pass. */
const TICK_ACT_LOOKUPS_PER_PASS = 40;

/**
 * True when the key has an act with `action`. A key `exit:<id>` or `block:<id>` names an
 * event, and its act is stored after that event. The lookup is an existence check on the act
 * index, so its work is bounded by the acts of the key. A pass makes at most
 * `TICK_ACT_LOOKUPS_PER_PASS` lookups: the row that would pass the cap waits and is served
 * first in the next pass (see `resumeRules`).
 */
const hasAct = (ctx: TickCtx, key: string, action: TickAction): boolean => {
  const after = /^(?:exit|block):(\d+)$/.exec(key)?.[1];
  if (ctx.calls !== undefined && !ctx.calls.takeLookup(TICK_ACT_LOOKUPS_PER_PASS))
    throw new TickDeferred(`${key}: the pass reached its cap of act lookups`);
  return ctx.store.hasTickActAfter(after === undefined ? 0 : Number(after), key, action);
};

function flagOf(
  ctx: Pick<TickCtx, "failed" | "tally" | "store">,
  project: string,
  flags: FlagWritten[],
  flag: FlagWritten,
): void {
  const written = recordFlag(ctx, project, flag);
  if (written !== null) flags.push(written);
}

/** The card reads of this pass, kept on the pass context so each card is read once. */
const cardReads = new WeakMap<object, CardReads>();

function readsOf(ctx: TickCtx): CardReads {
  const kept = cardReads.get(ctx);
  if (kept !== undefined) return kept;
  const fresh = newCardReads();
  cardReads.set(ctx, fresh);
  return fresh;
}

/** The cards of blocked Engineers that wait for a resume slot in this pass, by project. */
const slotWaits = new WeakMap<object, Map<string, Set<string>>>();

function waitingFor(ctx: TickCtx, project: string): Set<string> {
  const byProject = slotWaits.get(ctx) ?? new Map<string, Set<string>>();
  slotWaits.set(ctx, byProject);
  const cards = byProject.get(project) ?? new Set<string>();
  byProject.set(project, cards);
  return cards;
}

/**
 * Why the session's machine can never take an Engineer, ignoring load: its entry sets `engineers`
 * to false (by `takesEngineers`) or `slots` below 1. Null for a machine with no entry and any machine that can.
 */
function closedReason(session: SessionRow, ctx: TickCtx): string | null {
  // A verifier runs on HQ by design: the Engineer rule below does not apply to it.
  if (session.verifier === true) return null;
  const machines = ctx.life.machines;
  const machine = machines?.[session.machine];
  if (machine === undefined) return null;
  if (!takesEngineers(session.machine, machine, machines)) return "engineers is false";
  if (machine.slots < 1) return `slots is ${machine.slots}`;
  return null;
}

/** Opens the one blocker of a card whose gone Engineer sits on a closed machine. */
function openClosedBlocker(
  ctx: TickCtx,
  project: string,
  card: string,
  machine: string,
  reason: string,
): void {
  const key = reason === "engineers is false" ? "engineers" : "slots";
  const set = key === "engineers" ? "to true" : "to 1 or more";
  openBlocker(ctx.store, {
    card,
    project,
    cause: `machine-closed.${machine}`,
    detail: `${card} has a gone Engineer on machine ${machine}, which takes no Engineer: ${reason}`,
    remedy: configCommand(`set machines.${machine}.${key} ${set} in the devd config`),
    check: { kind: "holder-answer" },
  });
}

/** The cards of the wait in this pass, each with the machine of its session and whether it takes Engineers. */
function waitingRecord(
  ctx: TickCtx,
  project: string,
): { card: string; machine: string; takes: boolean }[] {
  const machines = ctx.life.machines;
  return [...waitingFor(ctx, project)].map((card) => {
    const machine =
      ctx.store
        .listSessions()
        .findLast((r) => r.name === engineerName(storedKey(card)) && r.verifier !== true)
        ?.machine ?? HQ_MACHINE;
    const entry = machines?.[machine];
    const takes =
      entry === undefined || (takesEngineers(machine, entry, machines) && entry.slots >= 1);
    return { card, machine, takes };
  });
}

/** True when only a free slot or the Engineer cap keeps the gone Engineer from resuming on its machine. */
export function lacksResumeRoom(session: SessionRow, ctx: TickCtx): boolean {
  const running = ctx.store.runningSessions();
  const { maxEngineers, standalone } = ctx.life;
  if (session.machine === HQ_MACHINE)
    return !placeEngineer({
      machines: undefined,
      project: "",
      running,
      reachable: new Set(),
      maxEngineers,
      standaloneSlots: standalone?.slots,
      // A verifier of a standalone install holds no Engineer slot.
      verifierOnHq: standalone !== undefined && session.verifier === true,
    }).ok;
  const machine = ctx.life.machines?.[session.machine];
  if (machine === undefined) return false;
  const project = session.project ?? "";
  return !placeEngineer({
    machines: { [session.machine]: { ...machine, repos: { [project]: [session.cwd] } } },
    project,
    running,
    reachable: new Set([session.machine]),
    maxEngineers,
  }).ok;
}

/**
 * True when stored state alone shows that a blocked row is held: unread messages, a Done card, a
 * stopped TL, or an open ask on a block that is not a cap block. It reads no card.
 */
function heldAlready(ctx: TickCtx, project: string, row: Row, card: string): boolean {
  const machine = text(row.machine);
  const session = ctx.store
    .listSessions()
    .findLast(
      (r) =>
        r.name === engineerName(storedKey(card)) && r.verifier !== true && r.machine === machine,
    );
  if (session === undefined || session.status !== "gone") return true;
  const found = blockOf(ctx.store, card, session.session_id);
  const capBlocked =
    found !== null &&
    (isCapRefusal(found.operation) || isCapFail(ctx, card, found.operation, found.block));
  const cap = capBlocked;
  if (unreadHolds(ctx.store, row, session, cap)) return true;
  if (ctx.store.hasCardDone(card) || projectStopHolds(session, ctx.store)) return true;
  if (heldScope(ctx.store, card) !== null) return true;
  return !cap && found?.operation.kind !== "review.call" && hasOpenAsk(ctx, project, session, card);
}

/**
 * True when the stored session no longer matches a crash resume: it is not gone, it ended by a
 * block, or it has an open ask to the TL. The scan row can be older than the store.
 */
function crashStale(ctx: TickCtx, project: string, session: SessionRow, card: string): boolean {
  const fresh = ctx.store.getSession(session.session_id);
  if (fresh === null || fresh.status !== "gone") return true;
  return fresh.exit_reason === "blocked" && hasOpenAsk(ctx, project, fresh, card);
}

/**
 * True when the last resume refusal was `box-full` and the box ledger of the session's machine still
 * holds the count the refusal met. The count is the HQ ledger, or the worker count this pass read;
 * An unreadable count holds; null when the refusal is not box-full.
 */
async function workerCount(ctx: TickCtx, machine: string) {
  await readBoxes(ctx);
  return ctx.boxCounts?.get(machine);
}

async function boxStillFull(
  ctx: TickCtx,
  session: SessionRow,
  reason: string,
): Promise<boolean | null> {
  const met = isBoxFullReason(reason) ? /box full: (\d+)\//.exec(reason) : null;
  if (met === null) return null;
  const now =
    session.machine === HQ_MACHINE
      ? await ctx.life.slots?.occupancy?.().then((r) => (r.ok ? r.value : null))
      : await workerCount(ctx, session.machine);
  if (!now) return true;
  return now.n >= Number(met[1]);
}

/** Resume the selected Engineer with the failed proof through the normal admission rules. */
export const resumeAfterVerification = (
  ctx: TickCtx,
  project: string,
  session: Parameters<typeof resumeStep>[2],
  message: string,
  step?: ResumeStepFn,
) => resumeStep(ctx, project, session, message, "message", step);

/** The shared ranking picks when `started` is a rank key, or when the tick starts with no lead. */
const ranksByScheduler = (ctx: TickCtx, project: string, open: OpenConnection | null): boolean =>
  open !== null &&
  (open.rankKeys?.includes("started") === true || startWithoutTl(ctx.config, project));

/** One pick per free slot, best first: stopped and ready work fill the openings in one pass. */
async function rankedTops(
  ctx: TickCtx,
  project: string,
  open: OpenConnection,
  free: readonly string[],
) {
  const picks = await candidates(ctx, open, free, project);
  return (
    (picks ?? [])
      .filter((p) => p.groom !== true)
      // A looping session is left to the crash rule, which flags it; it takes no slot here.
      .filter((p) => {
        if (!p.resume) return true;
        const s = ctx.store.newestEngineerSession(p.card, false);
        return s === undefined || s === null || !inCrashLoop(ctx, s, p.card);
      })
      .slice(0, workerRoom(ctx, project).room)
  );
}

/**
 * Starts a ready card that won the ranking. With no lead it waits for the blocked rows: a blocked
 * Engineer that needs a slot keeps it, so the card starts after `resumeRules` has read the holds.
 * Otherwise it starts now, before any scan-order resume can take the slot.
 */
async function startRanked(
  ctx: TickCtx,
  project: string,
  card: string,
  later: string[],
  work: RankedWork,
): Promise<void> {
  if (startWithoutTl(ctx.config, project)) later.push(card);
  else await startWinner(ctx, project, card, work);
}

/** What the ranked picks of one pass did: true once a card resumed or a winner started. */
type RankedWork = { done: boolean; held: Set<string> };

/**
 * Starts one ranked start winner. A winner that did not start leaves one `tick.start-skipped`
 * with the reason it was held; it never ends the pass for the other ready cards.
 */
async function startWinner(
  ctx: TickCtx,
  project: string,
  card: string,
  work: RankedWork,
): Promise<void> {
  const exit: FillExit = { why: "" };
  const started = await fillSlots(ctx, project, undefined, card, false, undefined, exit);
  if (started > 0) {
    work.done = true;
    return;
  }
  work.held.add(card);
  try {
    ctx.store.appendEvent("tick.start-skipped", {
      project,
      rule: "rankedStart",
      reason: "winner-held",
      card,
      why: exit.why || "spawn",
    });
  } catch (e) {
    recordError(ctx, project, card, "record", e);
  }
}

/** Resumes the stopped card that won the ranking; false when it has no session. */
async function resumeRanked(
  ctx: TickCtx,
  project: string,
  open: OpenConnection,
  card: string,
): Promise<boolean> {
  const session = ctx.store.newestEngineerSession(card, false);
  if (session === undefined || session === null) return false;
  ctx.store.appendEvent("tick.pick", {
    project,
    card,
    path: "scheduler",
    outcome: "resume",
    role_action: "resume",
    reason: pickReason(open),
  });
  await resumeStep(
    ctx,
    project,
    { session, card, key: `rank-resume:${card}:${session.session_id}` },
    "devd tick: this card won the pickup order and a slot is free. Continue where you stopped.",
    "message",
  );
  return true;
}

/** One ranked winner: `stop` ends the picks of the pass, `handled` took a slot, `none` did not. */
async function pickOne(
  ctx: TickCtx,
  project: string,
  open: OpenConnection,
  top: { readonly card: string; readonly resume: boolean },
  later: string[],
  skip: (reason: StartSkip) => void,
  work: RankedWork,
): Promise<"stop" | "handled" | "none"> {
  if (budgetEnded(ctx)) {
    if (!top.resume) skip("budget-ended");
    return "stop";
  }
  if (top.resume) {
    if (!(await resumeRanked(ctx, project, open, top.card))) return "none";
    work.done = true;
    return "handled";
  }
  if (waitingFor(ctx, project).size > 0) {
    skip("slot-wait");
    return "stop";
  }
  await startRanked(ctx, project, top.card, later, work);
  return "handled";
}

/**
 * With the `started` rank key, the scheduler ranks stopped and ready work with the one selector
 * the lead wake uses. When a stopped card wins, it resumes through the normal resume path and
 * the pass starts nothing else. True when it did. The winner and its reason are recorded.
 */
async function pickRanked(
  ctx: TickCtx,
  project: string,
  later: string[],
  skip: (reason: StartSkip) => void,
  work: RankedWork,
): Promise<void> {
  const open = connectionOf(ctx, project);
  if (open === null || !ranksByScheduler(ctx, project, open)) return;
  await readBoxes(ctx);
  const free = workerRoom(ctx, project).free;
  if (free.length === 0) return;
  const tops = await rankedTops(ctx, project, open, free);
  for (const top of tops) {
    const res = await pickOne(ctx, project, open, top, later, skip, work);
    if (res === "stop") break;
  }
}

/** True when a verifier of HQ would take a slot the machine does not have. */
function lacksVerifierSlot(ctx: TickCtx, session: SessionRow): boolean {
  if (session.verifier !== true || session.machine !== HQ_MACHINE) return false;
  const { busy, limit } = hqVerifierSlots(ctx);
  return busy >= limit;
}

/**
 * A hold of the last locked step: `reason` names it for the record, `text` is the refusal text of
 * the resume. "already resumed" and "not-cleared" are no hold: another resume answered the stop,
 * or the stop was never cleared.
 */
type BoundaryHold = {
  reason: HoldReason | "already resumed" | "not-cleared";
  text: string;
};

/** True when a live check sent the card's newest landing back: its Engineer has open work. */
function landingSentBack(ctx: TickCtx, card: string): boolean {
  const landed = ctx.store.landingCommit(CardId.parse(card));
  return (
    landed !== null &&
    ctx.store.landedEventsOfKind(card, "verify.sent-back").some((e) => e.data.commit === landed)
  );
}

/**
 * A landed or over card is never resumed and the hold would never end: the tick closes the stop.
 * `readCardState` is the one reader: a card moved back to open work, or a landing that a live
 * check sent back, reads as open and its wait ends through the normal resume. A verifier runs on a
 * landed card by design. True when the stop is closed.
 */
function closeLandedStop(ctx: TickCtx, stop: WaitStop, row: SessionRow): boolean {
  if (row.verifier === true) return false;
  if (readCardState(stop.card, ctx.life, []) === "open") return false;
  if (landingSentBack(ctx, stop.card)) return false;
  if (!ctx.store.eventExists("tick.stop-closed", { stop: stop.id }))
    ctx.store.appendEvent("tick.stop-closed", {
      stop: stop.id,
      session: stop.session,
      card: stop.card,
      reason: "card-landed",
    });
  return true;
}

/**
 * The checks of the last locked step before the restart, for a session with an open stop: it is
 * still stopped, the stop is still the newest and cleared, its condition and the card still allow
 * it. Returns the reason that holds the resume, or null.
 */
function stopBoundaryHold(ctx: TickCtx, stop: WaitStop, project: string): BoundaryHold | null {
  const row = ctx.store.getSession(stop.session);
  if (row === null || row.state !== "stopped")
    return { reason: "already resumed", text: "already resumed" };
  if (openWaitStops(ctx).get(stop.session)?.id !== stop.id)
    return { reason: "newer-stop", text: "a newer stop holds the session" };
  if (!stopCleared(ctx, stop.id)) return { reason: "not-cleared", text: "the stop is not cleared" };
  if (isParked(ctx.store, stop.card, project, ctx.config))
    return { reason: "parked", text: "the card is parked" };
  if (closeLandedStop(ctx, stop, row))
    return { reason: "already resumed", text: "the stop is closed: the card has landed" };
  const local = readLocal(ctx.store, ctx.life.clock.now(), stop);
  if (local !== null && local.state !== "satisfied")
    return { reason: "condition-no-longer-holds", text: "the condition no longer holds" };
  if (lacksVerifierSlot(ctx, row)) return { reason: "no-slot", text: "no slot" };
  return null;
}

/** The refused resumes after which the tick resumes a session no more. */
export const RESUME_REFUSED_CAP = 3;

/** A step the resume runs once, after its last check and the wake: its text ends the message. */
export type ResumeStepFn = () => Promise<string>;

/**
 * Resumes the session; on success counts it as `cause` and records the act. A given `step` runs
 * after the checks that follow the wake and before the session restarts; a held resume runs none.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: recovery checks surround the unlocked wake.
export async function resumeStep(
  ctx: TickCtx,
  project: string,
  s: { session: SessionRow; card: string; key: string; stop?: WaitStop; released?: boolean },
  message: string,
  cause: AutoResumeCause,
  step?: ResumeStepFn,
): Promise<void> {
  const { session, card, key } = s;
  ctx.resumed.landed = false;
  ctx.resumed.held = null;
  // A session stopped for a condition stays stopped until `resumeCleared` has seen it hold.
  const open = openWaitStops(ctx).get(session.session_id);
  if (open?.exited === true && !stopCleared(ctx, open.id)) return;
  const stop = open?.exited === true ? open : undefined;
  // A send-back or a message resume held with no stop leaves a record; a crash resume does not.
  const who = cause === "message" ? { session: session.session_id, card } : undefined;
  const hold = (why: HoldReason, detail: string | null = null) => {
    ctx.resumed.held = why;
    holdResume(ctx, stop, why, detail, who);
  };
  if (cause === "crash" && crashStale(ctx, project, session, card))
    return hold("stale-crash", "stale crash");
  if (projectStopHolds(session, ctx.store)) return hold("project-stopped", "project stopped");
  if (!autoResumeAllowed(session, ctx.store))
    return hold("auto-resume-off", "automatic resume is off");
  // A parked card is run outside devd: the tick starts nothing on it, a resume included.
  if (isParked(ctx.store, card, project, ctx.config)) return hold("parked", "the card is parked");
  if (!issueListed(ctx.config, project, card)) return hold("not-listed", "the card is not listed");
  // A terminal, held or unknown card is not resumed, whatever the cause (crash, cap or rebase).
  const notes: string[] = [];
  // A landed card closes the stop before the card-holds early return, which would leave it open.
  if (stop !== undefined && closeLandedStop(ctx, stop, session)) return;
  // A cleared stop is an Engineer's own stated wait, now over: a card In Review does not hold it.
  const holds = engineerCardHolds(
    session,
    ctx.life,
    readsOf(ctx),
    notes,
    s.released === true || stop !== undefined,
  );
  // An unknown card is an expected wait for the cache, not a failure: it is a deferral note.
  for (const note of notes)
    ctx.store.appendEvent("tick.deferral", { project, card, stage: "resume", error: note });
  if (holds) return hold("card-holds-session", "the card holds the session");
  // A session whose last resume ended in its first turn with a background command is not resumed again.
  if (stop === undefined && cause !== "crash" && (await firstTurnExit(ctx, session, card)) !== null)
    return;
  if (stop !== undefined && lacksVerifierSlot(ctx, session)) return hold("no-slot", "no slot");
  // A blocked Engineer with no free slot keeps the slot from a new start (see `produceRules`).
  const closed = cause === "crash" ? null : closedReason(session, ctx);
  if (closed !== null) openClosedBlocker(ctx, project, card, session.machine, closed);
  const backoff = ctx.store.resumeBackoff(session.session_id);
  // A session refused this many times is not resumed by the tick: a person resumes it by hand.
  // A full box is a normal wait, not a refusal of the session.
  const capped =
    backoff !== null && backoff.refusals >= RESUME_REFUSED_CAP && !isBoxFullReason(backoff.reason);
  // A session that the cap holds waits for no slot: it would keep the room from a card that can start.
  if (cause !== "crash" && closed === null && !capped && lacksResumeRoom(session, ctx))
    waitingFor(ctx, project).add(card);
  if (backoff !== null && capped) {
    openBlocker(ctx.store, {
      card,
      project,
      cause: `resume-refused-cap.${session.session_id}`,
      detail: `${card} has a stopped session that the tick resumed ${backoff.refusals} times in vain (last refusal: ${backoff.reason}); the tick resumes it no more`,
      remedy: { kind: "self", text: "a person resumes the session with devd resume" },
      check: { kind: "holder-answer" },
    });
    return hold("resume-refused-cap", backoff.reason);
  }
  if (backoff !== null) {
    // A box-full wait ends when the count drops, not when the time backoff ends. An unreadable
    // count holds the wait.
    const full = await boxStillFull(ctx, session, backoff.reason);
    if (full === true) return hold("no-slot", "no slot");
    if (full === null && ctx.life.clock.now() < backoff.until)
      return hold("resume-backoff", "resume backoff");
  }
  const refused = (why: string, full = false) => {
    ctx.store.recordResumeRefusal(session.session_id, why);
    // No free slot on any machine is a normal wait: a deferral, not an error.
    if (full) {
      hold("no-slot", "no slot");
      ctx.store.appendEvent("tick.deferral", {
        project,
        card,
        stage: "resume",
        error: `resume refused: ${why}`,
      });
      return;
    }
    hold("resume-refused", why);
    if (/worktree .* is missing/.test(why))
      recordErrorOnce(ctx, project, card, "resume", `resume refused: ${why}`);
    else recordError(ctx, project, card, "resume", `resume refused: ${why}`);
  };
  // The settings HQ cannot enforce for a Codex Engineer hold until the config changes: name the key once.
  const unenforced = launchSettingsRefusal(session, ctx.life);
  if (unenforced !== null) {
    recordErrorOnce(ctx, project, card, "resume", `resume refused: ${unenforced}`);
    return hold("launch-settings", unenforced);
  }
  let release = () => {};
  // Why the last locked check held the resume: a hold is no refusal and leaves no backoff.
  const boundary: { held: BoundaryHold | null } = { held: null };
  // The checks of the last locked step. They run before the wake and again under the lock.
  const lockedRefusal = (): string | null => {
    if (isParked(ctx.store, card, project, ctx.config)) return "the card is parked";
    if (stop !== undefined) {
      boundary.held = stopBoundaryHold(ctx, stop, project);
      if (boundary.held !== null) return boundary.held.text;
    }
    return issueAllowlistRefusal(ctx.config, project, card);
  };
  // The record of a refusal of `lockedRefusal`: a park or a hold, never a failed resume.
  const answerLockedRefusal = (): void => {
    if (isParked(ctx.store, card, project, ctx.config)) {
      hold("parked", "the card is parked");
      return;
    }
    if (!issueListed(ctx.config, project, card)) {
      hold("not-listed", "the card is not listed");
      return;
    }
    if (boundary.held === null) return;
    const { reason } = boundary.held;
    if (reason !== "already resumed" && reason !== "not-cleared") hold(reason, boundary.held.text);
  };
  try {
    const prepared = await prepareResume(session, ctx.life);
    if (prepared.refusal !== null) return hold("prepare-refused", lastLine(prepared.refusal));
    // Every gate that can refuse the resume runs before the wake: a refused resume starts no VM.
    if (stop !== undefined && readLocal(ctx.store, ctx.life.clock.now(), stop) === null) {
      const early = await readStop(ctx, project, stop);
      if (early.state !== "satisfied")
        return hold("condition-no-longer-holds", "the condition no longer holds");
    }
    if (lockedRefusal() !== null) return answerLockedRefusal();
    // The start can take minutes, so it runs without the sessions lock.
    const woken = await ctx.unlocked(() => wakeForRowDetailed(session, ctx.life));
    if (!woken.ok) {
      refused(woken.error.error, woken.error.full);
      return;
    }
    release = woken.value.release;
    // The wake ran without the lock: a stop or a park made meanwhile still holds.
    if (projectStopHolds(session, ctx.store)) return hold("project-stopped", "project stopped");
    if (isParked(ctx.store, card, project, ctx.config)) return hold("parked", "the card is parked");
    if (!issueListed(ctx.config, project, card))
      return hold("not-listed", "the card is not listed");
    if (cause === "crash" && crashStale(ctx, project, session, card))
      return hold("stale-crash", "stale crash");
    // A condition that reads the tracker or the environment is read again after the wake.
    if (stop !== undefined && readLocal(ctx.store, ctx.life.clock.now(), stop) === null) {
      const again = await readStop(ctx, project, stop);
      if (again.state !== "satisfied")
        return hold("condition-no-longer-holds", "the condition no longer holds");
    }
    const extra = step === undefined ? "" : await step();
    const res = await resumeSessionLocked(
      {
        session: session.session_id,
        message: `${message}${extra}`,
        env: ctx.env,
        exact: true,
        tickRule: key.split(":")[0] ?? cause,
        ...(stop === undefined ? {} : { stopId: stop.id }),
        // The resume reads and prepares first: a park made meanwhile still holds.
        refusal: lockedRefusal,
      },
      ctx.life,
      undefined,
      false,
      prepared,
    );
    if (!res.ok) {
      // A park is an operator's choice, not a failed resume: no refusal record.
      // A hold of the last locked check: the stop stays open and the next pass tries again.
      if (
        isParked(ctx.store, card, project, ctx.config) ||
        !issueListed(ctx.config, project, card) ||
        boundary.held !== null
      )
        return answerLockedRefusal();
      const why = lastLine(
        res.error.kind === "refused" ? res.error.reason : describeLifecycleError(res.error),
      );
      refused(
        why,
        (res.error.kind === "refused" || res.error.kind === "session") && res.error.full === true,
      );
      return;
    }
  } catch (e) {
    // A card refresh the read cap refused: the row stays gone, and the row loop carries it to the next pass.
    if (e instanceof TickDeferred) {
      hold("read-budget-ended", "the pass read budget ended");
      throw e;
    }
    // After the runner resumed, only store writes are left: they are records, not the resume.
    recordError(ctx, project, card, ctx.resumed.landed ? "record" : "resume", e);
    if (!ctx.resumed.landed) hold("resume-refused", e instanceof Error ? e.message : String(e));
    return;
  } finally {
    release();
  }
  try {
    ctx.store.clearResumeBackoff(session.session_id);
    ctx.store.recordAutoResume(session.session_id, cause);
  } catch (e) {
    recordError(ctx, project, card, "record", e);
    return;
  }
  waitingFor(ctx, project).delete(card);
  clearOnceError(ctx, card);
  recordAct(ctx, project, { key, card, session: session.session_id, action: "resume" });
}

const HOW: Record<string, string> = {
  none: "the process ended",
  "wall-time": "the wall-time limit",
};

/** An exit this soon after a crash resume is a crash loop: tick does not resume it again. */
const CRASH_LOOP_MS = 60 * 60 * 1000;

/**
 * True when the session's latest exit came less than `CRASH_LOOP_MS` after its last crash
 * resume. Both times are stored, so the answer for one exit is the same on every later pass.
 * A session with a crash resume and no stored exit counts as a loop.
 */
function crashLoop(ctx: TickCtx, session: SessionRow): boolean {
  const resumed = ctx.store.lastAutoResumeAt(session.session_id, "crash");
  if (resumed === null) return false;
  const ended = ctx.store.latestExitTimes([session.session_id]).get(session.session_id);
  return ended === undefined || ended - resumed < CRASH_LOOP_MS;
}

/**
 * True when the card's newest handoff was made by this session in its current attempt: the
 * process ended on purpose after `devd done` or `devd stuck`, so it is not a crash.
 */
function exitedAfterHandoff(ctx: TickCtx, session: SessionRow, card: string): boolean {
  const h = ctx.store.latestHandoff(card);
  return (
    h !== null &&
    h.session_id === session.session_id &&
    h.attempt === ctx.store.sessionAttempt(session.session_id)
  );
}

/** An exit that the crash rule may treat as a crash: not on purpose, not by the card cap. */
function crashCandidate(ctx: TickCtx, session: SessionRow, card: string, reason: unknown): boolean {
  // `ended`: the process ended after the normal end of its last turn, so it is not a crash.
  if (reason !== null && reason !== "wall-time") return false;
  if (stoppedByCardCap(ctx.store, session)) return false;
  return !exitedAfterHandoff(ctx, session, card);
}

/** The crash rule flags this session and does not resume it. */
function inCrashLoop(ctx: TickCtx, session: SessionRow, card: string): boolean {
  return crashCandidate(ctx, session, card, session.exit_reason) && crashLoop(ctx, session);
}

async function goneRow(
  ctx: TickCtx,
  project: string,
  session: SessionRow,
  row: Row,
  card: string,
  flags: FlagWritten[],
): Promise<void> {
  const reason = row.exit_reason;
  if (!crashCandidate(ctx, session, card, reason)) return;
  const how = HOW[typeof reason === "string" ? reason : "none"] ?? "";
  const key = exitKey(ctx, session);
  const background = await firstTurnExit(ctx, session, card);
  if (background !== null) {
    flagOf(ctx, project, flags, {
      card,
      key: `first-turn-exit:${key}`,
      text: firstTurnExitLine(card, background),
    });
    return;
  }
  if (crashLoop(ctx, session)) {
    flagOf(ctx, project, flags, { card, key, text: endedAgainLine(card, how) });
    return;
  }
  if (hasAct(ctx, key, "resume")) return;
  await resumeStep(ctx, project, { session, card, key }, crashMessage(how), "crash");
}

function isCapRefusal(operation: EventRow): boolean {
  return (
    operation.kind === "review.refused" &&
    (operation.data.reason === "cap-reached" || operation.data.reason === "rebase-cap-reached")
  );
}

/**
 * A last-round FAIL: the verdict is FAIL and the fix rounds used have reached the cap. Once
 * the raise ran (its act or its receipt), the block still counts, so a later pass can retry
 * the resume.
 */
function isCapFail(ctx: TickCtx, card: string, operation: EventRow, block: EventRow): boolean {
  if (operation.kind !== "review.call" || operation.data.outcome !== "FAIL") return false;
  const raised =
    hasAct(ctx, `block:${block.id}`, "raise-cap") ||
    ctx.store.cardEvents(card).some((e) => e.id > block.id && e.kind === "review.cap-raised");
  const b = ctx.store.reviewBudget(card);
  // The raise counts the rebase-review rounds once the card is rebased or one was used.
  const rebase = b.rebased_at !== null || b.rebase_rounds_used > 0;
  const atCap = rebase
    ? b.rebase_rounds_used >= capOf("rebase", b)
    : b.rounds_used >= capOf("normal", b);
  return raised || atCap;
}

type CapBlock = {
  readonly session: SessionRow;
  readonly card: string;
  readonly key: string;
  readonly blockId: number;
  readonly reason: string | null;
};

/** What the raise step decided: go on to the resume, or end the row for this tick. */
type Raised = "go-on" | "limit" | "stop";

/** Step `raise-cap`: runs `devd review raise-cap` unless it already ran or left a receipt. */
async function raiseStep(
  ctx: TickCtx,
  project: string,
  s: CapBlock,
  flags: FlagWritten[],
): Promise<Raised> {
  const { card, key } = s;
  const receipt = ctx.store
    .cardEvents(card)
    .some((e) => e.id > s.blockId && e.kind === "review.cap-raised");
  if (hasAct(ctx, key, "raise-cap") || receipt) return "go-on";
  let res: Awaited<ReturnType<TickCtx["seams"]["raiseCap"]>>;
  try {
    res = await ctx.seams.raiseCap(card);
  } catch (e) {
    recordError(ctx, project, card, "raise", e);
    return "stop";
  }
  const act = (action: TickAction) =>
    recordAct(ctx, project, { key, card, session: s.session.session_id, action });
  if (res.exitCode === 3 && res.stderr.includes("review-cap-limit"))
    return act("cap-limit") ? "limit" : "stop";
  if (res.exitCode !== 0) {
    const detail = res.stderr.trim();
    const why = detail === "" ? "" : `: ${detail}`;
    if (detail.includes("refused scope-mismatch")) scopeRefusedFlag(ctx, project, s, flags, detail);
    recordError(ctx, project, card, "raise", `raise-cap exited ${res.exitCode}${why}`);
    return "stop";
  }
  return act("raise-cap") ? "go-on" : "stop";
}

const REFUSED_FILES = /the branch changes (.+?), which no Decided scope names/;

/**
 * One notice to the TL for a `scope-mismatch` refusal of `raise-cap`: it names the refused
 * files and the fix. The key holds the files, so an unchanged refusal is told once.
 */
function scopeRefusedFlag(
  ctx: TickCtx,
  project: string,
  s: CapBlock,
  flags: FlagWritten[],
  detail: string,
): void {
  const files = REFUSED_FILES.exec(detail)?.[1] ?? "files outside the Decided scope";
  const key = `scope-refused:${s.blockId}:${files}`;
  if (ctx.store.eventsWithKey("tick.flag", key).length > 0) return;
  const text = `${s.card} is blocked: the review cap cannot be raised, the branch changes ${files}, which no Decided scope names. Add a Decided scope line that covers it, then run devd review spec.`;
  flagOf(ctx, project, flags, { card: s.card, key, text });
}

/** Thrown when the latest card text of a card with recorded branch paths cannot be read. */
export class ScopeUnreadable extends Error {}

/**
 * The changed paths of the card branch that match no `scope:` path of the latest card text,
 * with the paths from the newest review of the card. Empty when no review logged paths and
 * no hold is active; throws `ScopeUnreadable` when the card text cannot be read then.
 */
export async function scopeMismatch(
  store: Store,
  card: string,
  readText: () => Promise<string | null>,
  current?: readonly string[] | null,
  approval?: (text: string) => boolean | undefined,
): Promise<string[]> {
  // The current branch diff, when the caller read it, replaces the paths of the review history.
  const paths = current ?? reviewedPaths(store, card);
  if ((paths === null || paths.length === 0) && heldScope(store, card) === null) return [];
  const text = await readText();
  if (text === null) throw new ScopeUnreadable(`the card text of ${card} cannot be read`);
  return scopeOf(store, card, paths, text, current != null, approval?.(text));
}

/** Posts the card comment unless it was posted; true when the comment stands. */
async function commentScopeHold(
  ctx: TickCtx,
  project: string,
  open: OpenConnection,
  id: string,
  mismatch: readonly string[],
): Promise<boolean> {
  if (toldScope(ctx.store, id, mismatch)) return true;
  const sent = await commentCard(open, id, scopeMismatchLine(id, mismatch));
  if (!sent.ok) recordError(ctx, project, id, "record", "the scope comment failed");
  return sent.ok;
}

/** Tells the TL; true when the tell went out. */
async function tellScopeHold(
  ctx: TickCtx,
  project: string,
  card: string,
  mismatch: readonly string[],
): Promise<boolean> {
  const res = await ctx.tell(
    ["tell", `tl:${project}`, scopeHoldTell(card, mismatch)],
    undefined,
    undefined,
    "scope-hold",
  );
  if (res.exitCode === 0) return true;
  const why = (res.stderr || res.stdout).trim();
  recordError(
    ctx,
    project,
    card,
    "record",
    `tell tl:${project} failed (exit ${res.exitCode}): ${why}`,
  );
  return false;
}

/**
 * True when the cap block must wait. It records the hold, then writes one card comment that
 * names the paths and records that it did; a failed comment is tried again on the next pass.
 * An unreadable branch or card text also waits, with a deferral note.
 * @public The send-site tests run it.
 */
export async function holdForScope(ctx: TickCtx, project: string, card: string): Promise<boolean> {
  const id = cardRefSafe(card);
  if (!id.success) return false;
  const got: { open: OpenConnection | null } = { open: null };
  let mismatch: string[];
  try {
    mismatch = await scopeMismatch(
      ctx.store,
      card,
      async () => {
        got.open = connectionOf(ctx, project);
        if (got.open === null) return null;
        const read = await readCard(got.open, id.data);
        return read.ok ? read.value.description : null;
      },
      undefined,
      (text) => evidenceApproval(ctx.store, ctx.config, card, project, text),
    );
  } catch (e) {
    if (!(e instanceof ScopeUnreadable)) throw e;
    ctx.store.appendEvent("tick.deferral", { project, card, stage: "resume", error: e.message });
    return true;
  }
  const stage = (name: string, paths: readonly string[] = []) =>
    ctx.store.appendEvent("tick.deferral", {
      project,
      card,
      stage: name,
      error: name,
      paths: [...paths],
    });
  if (mismatch.length === 0) {
    clearScopeHold(ctx.store, card);
    return false;
  }
  if (heldScope(ctx.store, card)?.join("\0") !== mismatch.join("\0")) stage("scope-hold", mismatch);
  if (got.open === null) return true;
  if (await commentScopeHold(ctx, project, got.open, id.data, mismatch)) {
    if (!toldScope(ctx.store, card, mismatch)) stage("scope-told", mismatch);
    const tlTold = toldScope(ctx.store, card, mismatch, "scope-tl-told");
    if (!tlTold && (await tellScopeHold(ctx, project, card, mismatch)))
      stage("scope-tl-told", mismatch);
  }
  return true;
}

/** The two steps of a cap block, in order: raise the cap, then resume. */
async function capBlock(
  ctx: TickCtx,
  project: string,
  s: CapBlock,
  flags: FlagWritten[],
): Promise<void> {
  const { card, key } = s;
  const limitFlag = () =>
    flagOf(ctx, project, flags, { card, key, text: capLimitLine(card, s.reason) });
  if (hasAct(ctx, key, "resume")) return;
  if (hasAct(ctx, key, "cap-limit")) return limitFlag();
  if (await holdForScope(ctx, project, card)) return;
  const raised = await raiseStep(ctx, project, s, flags);
  if (raised === "limit") return limitFlag();
  if (raised !== "go-on") return;
  if (capStillHolds(ctx, project, s)) return;
  await resumeStep(ctx, project, s, capMessage(card), "cap");
}

/**
 * True when the review cap that blocked the Engineer is not cleared: the cap is not above the
 * rounds used. The resume waits, and one record names the gate, the cap and the attempts.
 */
function capStillHolds(ctx: TickCtx, project: string, s: CapBlock): boolean {
  const { cleared, gate, cap, attempts } = capState(ctx.store, s.card);
  if (cleared) return false;
  const key = `cap-hold:${s.blockId}:${gate}:${cap}:${attempts}`;
  if (ctx.store.eventsWithKey("tick.deferral", key).length === 0)
    ctx.store.appendEvent("tick.deferral", {
      project,
      card: s.card,
      stage: "cap-hold",
      key,
      error: `resume held: ${gate} is ${cap}, attempts used ${attempts}`,
      gate,
      cap,
      attempts,
    });
  return true;
}

/**
 * True when the session has an open ask to the project's TL stored in the window of its current
 * block: from the time of its previous block (or its start) up to now. The ask and the block
 * live in two tables, so only their times order them; a tie counts as in the window.
 */
function hasOpenAsk(ctx: TickCtx, project: string, session: SessionRow, card: string): boolean {
  const blocks = ctx.store
    .cardEvents(card)
    .filter((e) => e.kind === "card.blocked" && e.data.session === session.session_id);
  const from = blocks.length >= 2 ? (blocks.at(-2)?.at ?? session.started_at) : session.started_at;
  return ctx.store
    .openAsksFrom([session.session_id, engineerName(storedKey(card))])
    .some((a) => a.to_addr === `tl:${project}` && a.created_at >= from);
}

async function blockedRow(
  ctx: TickCtx,
  project: string,
  session: SessionRow,
  row: Row,
  card: string,
  flags: FlagWritten[],
): Promise<void> {
  const reason = text(row.blocked_reason);
  const found = blockOf(ctx.store, card, session.session_id);
  if (found === null) {
    if (hasOpenAsk(ctx, project, session, card)) return;
    const key = exitKey(ctx, session);
    return flagOf(ctx, project, flags, { card, key, text: blockedLine(card, reason) });
  }
  const { block, operation } = found;
  const key = `block:${block.id}`;
  if (isCapRefusal(operation) || isCapFail(ctx, card, operation, block))
    return capBlock(ctx, project, { session, card, key, blockId: block.id, reason }, flags);
  if (isRebaseConflict(operation) && ctx.store.autoResumesOf(session.session_id, "rebase") === 0) {
    if (hasAct(ctx, key, "resume")) return;
    return resumeStep(ctx, project, { session, card, key }, REBASE_MESSAGE, "rebase");
  }
  if (!isRebaseConflict(operation)) {
    if (hasAct(ctx, key, "resume")) return;
    const done = await doneDependency(ctx, project, card, reason);
    if (done !== null)
      return resumeStep(
        ctx,
        project,
        { session, card, key },
        dependencyMessage(done),
        "dependency",
      );
  }
  if (hasOpenAsk(ctx, project, session, card)) return;
  flagOf(ctx, project, flags, { card, key, text: blockedLine(card, reason) });
}

const CARD_IN_TEXT = /(?<![A-Za-z0-9-])[A-Z][A-Z0-9]*-\d+(?![A-Za-z0-9-])/g;
const dependencyMessage = (id: string): string => `${id} is Done; go on from where you stopped.`;

/**
 * The first card named in the reason that is Done, when every card named (but the session's
 * own) is Done; null otherwise. A card whose state cannot be read counts as not Done, and so
 * does a Done that devd's own record does not accept (`closedForDevd`).
 */
export async function doneDependency(
  ctx: TickCtx,
  project: string,
  own: string,
  reason: string | null,
): Promise<string | null> {
  const named = [...new Set(reason?.match(CARD_IN_TEXT) ?? [])].filter((id) => id !== own);
  if (named.length === 0) return null;
  const open = connectionOf(ctx, project);
  if (open === null) return null;
  for (const name of named) {
    const id = cardRefSafe(name);
    if (!id.success) return null;
    const read = await readCard(open, id.data);
    if (!read.ok || !closedForDevd(ctx.store, open, name, read.value.state)) return null;
  }
  return named[0] ?? null;
}

function storedSession(
  ctx: Pick<TickCtx, "store">,
  machine: string | null,
  card: string,
): SessionRow | undefined {
  return ctx.store
    .listSessions()
    .findLast(
      (r) =>
        r.name === engineerName(storedKey(card)) && r.verifier !== true && r.machine === machine,
    );
}

const storedUnreachable = (
  ctx: Pick<TickCtx, "store">,
  machine: string | null,
  card: string,
): boolean => storedSession(ctx, machine, card)?.status === "unreachable";

/**
 * Keeps the stored status of the scanned rows true: a row the scan could not reach becomes
 * `unreachable`, and one the scan reads again returns to its state.
 */
export function storeReach(ctx: Pick<TickCtx, "store">, row: Row): void {
  const card = text(row.card_id);
  const machine = text(row.machine);
  // A failed read on HQ itself says nothing about a VM; only a worker machine can be out of reach.
  if (card === null || machine === null || machine === HQ_MACHINE) return;
  const session = storedSession(ctx, machine, card);
  if (session === undefined || session.status === "gone") return;
  if (row.attention !== "unreachable") {
    ctx.store.markSessionReachable(session.session_id);
    return;
  }
  ctx.store.markSessionUnreachable(session.session_id, {
    error: text(row.error) ?? "no error recorded",
    power_state: ctx.store.getMachinePower(machine)?.state ?? "unknown",
    last_activity_at: session.idle_since ?? session.resumed_at ?? session.started_at,
    liveness: null,
  });
}

/** One notice for each unreachable episode of an Engineer row of the project, not one per tick. */
export function episodeFlags(
  ctx: Pick<TickCtx, "failed" | "tally" | "store">,
  project: string,
  flags: FlagWritten[],
): void {
  const told = (key: string): boolean =>
    ctx.store.eventsWithKey("tick.flag", key).some((e) => e.data.project === project);
  for (const row of ctx.store.unreachableSessions()) {
    if (row.project !== project || row.card_id === null || row.role !== "engineer") continue;
    const key = `unreachable-episode:${row.session_id}:${row.unreachable_since}`;
    if (told(key)) continue;
    const power = recordedMachinePower(ctx.store, row.machine);
    flagOf(ctx, project, flags, {
      card: row.card_id,
      key,
      text: `${unreachableEpisodeLine(row)}; last recorded machine power: ${power}`,
    });
  }
}

/** How long before the recorded stop the idle sweep's own stop event may lie. */
const SWEEP_STOP_WINDOW_MS = 10 * 60_000;
/** The stop event is written before the provider stops the machine; the record follows. */
const SWEEP_STOP_SLACK_MS = 60_000;

/**
 * True when the newest stop event of `machine` that is not later than the power record plus
 * a minute has caller `sweep` and lies at most 10 minutes before the record. The idle sweep
 * stopped the machine on purpose, so the stop is no fault. Reads stored events only.
 */
export function stoppedBySweep(
  store: Pick<TickCtx["store"], "eventsOfKind">,
  machine: string,
  changedAt: number,
): boolean {
  const newest = store
    .eventsOfKind({ since: changedAt - SWEEP_STOP_WINDOW_MS }, "machine.stop")
    .filter((e) => e.data.machine === machine && e.at <= changedAt + SWEEP_STOP_SLACK_MS)
    .at(-1);
  return newest?.data.caller === "sweep";
}

/**
 * One notice to the EM for each stopped-machine episode of a configured worker that has no
 * session left on it. The episode is the recorded `stopped` state: a machine that reads
 * running again gets a new record when it stops, so it gets a new notice. HQ never counts.
 */
export function stoppedWorkerFlags(
  ctx: Pick<TickCtx, "failed" | "tally" | "store" | "config">,
  project: string,
  flags: FlagWritten[],
): void {
  const machines = Object.keys(ctx.config.machines ?? {}).filter((a) => a !== HQ_MACHINE);
  if (machines.length === 0) return;
  // The episode belongs to the machine, not to a project: any project's record covers it.
  const recorded = (key: string): boolean => ctx.store.eventsWithKey("tick.flag", key).length > 0;
  const told = (key: string): boolean => ctx.store.eventsWithKey("tick.notice", key).length > 0;
  const rows = ctx.store.listSessions();
  for (const alias of machines) {
    const power = ctx.store.getMachinePower(alias);
    if (power?.state !== "stopped") continue;
    if (rows.some((r) => r.machine === alias && r.status !== "gone")) continue;
    if (stoppedBySweep(ctx.store, alias, power.changed_at)) continue;
    const key = `machine-stopped:${alias}:${power.changed_at}`;
    // Once the notice is delivered the episode is closed. Until then the flag is handed on
    // each pass, so a notice that was held back is tried again.
    if (told(key)) continue;
    const flag: FlagWritten = {
      card: alias,
      key,
      text: `${alias} has been stopped (power state stopped) with no session on it; it takes no new Engineer until it runs again; since ${when(power.changed_at)}`,
      levels: ["em"],
    };
    if (recorded(key)) flags.push(flag);
    else flagOf(ctx, project, flags, flag);
  }
}

/** Flags each card that was unreachable on this run and the two before it. */
export function streakFlags(
  ctx: Pick<TickCtx, "failed" | "tally" | "store">,
  project: string,
  unreachable: ReadonlyMap<string, Row>,
  flags: FlagWritten[],
): void {
  // The project's runs, newest first, down to the newest run that lists none of the cards
  // still in a streak: no card's streak reaches past it.
  const prior: EventRow[] = [];
  const open = new Set(unreachable.keys());
  if (open.size > 0)
    ctx.store.eachEventNewestFirst("tick.run", { project }, (run) => {
      const listed = run.data.unreachable;
      for (const card of open)
        if (!Array.isArray(listed) || !listed.includes(card)) open.delete(card);
      if (open.size === 0) return false;
      prior.push(run);
      return true;
    });
  for (const [card, row] of unreachable) {
    let first: EventRow | null = null;
    let runs = 1;
    for (const run of prior) {
      const listed = run.data.unreachable;
      if (!Array.isArray(listed) || !listed.includes(card)) break;
      first = run;
      runs++;
    }
    if (first === null || runs < UNREACHABLE_TICKS) continue;
    // A row stored as unreachable has its own notice, once per episode.
    if (storedUnreachable(ctx, text(row.machine), card)) continue;
    const machine = text(row.machine);
    const power = recordedMachinePower(ctx.store, machine);
    const line = `${unreachableLine(card, machine ?? "?", text(row.error))}; last recorded machine power: ${power}`;
    flagOf(ctx, project, flags, { card, key: `unreachable:${first.id}`, text: line });
  }
}

/** A verifier's row stands for its Engineer on another machine: the Engineer's exit reason counts. */
const ownRow = (row: Row, session: SessionRow): Row =>
  session.machine === text(row.machine) ? row : { ...row, exit_reason: session.exit_reason };

/**
 * True when no Engineer is expected for the card: it is held for an owner need, stopped on
 * purpose, it is in verify, or it landed. Its gone or blocked row makes no session lookup.
 */
function noEngineerExpected(ctx: TickCtx, card: string): boolean {
  return (
    cardOwnerNeeds(ctx.store, card).length > 0 || cardInVerify(ctx, card) || cardLanded(ctx, card)
  );
}

/**
 * A scan row whose own address is `<machine>/ver:<card>` is a verifier row: it has no Engineer
 * to resume and is no error. It counts when the store holds that row.
 */
function keepGoneVerifier(ctx: TickCtx, row: Row, card: string, machine: string): boolean {
  if (row.address !== `${machine}/${verifierName(storedKey(card))}`) return false;
  const found = rowNamedSession(ctx.store, card, machine, row.address);
  if (found === undefined) return false;
  ctx.logger?.log({ kind: "tick_keep", rule: "gone-verifier", session: found.session_id, card });
  return true;
}

/** The Engineer row of a scan row; a gone verifier row can sit on another machine than its Engineer. */
function rowSession(ctx: TickCtx, card: string, machine: string): SessionRow | undefined {
  const rows = ctx.store.engineerRowsOf(card);
  const engineers = rows.filter((r) => r.verifier !== true);
  const onVerifier = rows.some((r) => r.verifier === true && r.machine === machine);
  return (
    engineers.findLast((r) => r.machine === machine) ?? (onVerifier ? engineers.at(-1) : undefined)
  );
}

/** A scan row with no Engineer row is an error, unless its only rows never launched an Engineer. */
function noRowSession(ctx: TickCtx, project: string, card: string, machine: string): void {
  const rows = ctx.store.sessionsNamed(engineerName(storedKey(card)));
  if (rows.some((r) => neverLaunched(r) && r.machine === machine)) return;
  if (cardEnded(ctx, card)) return;
  recordError(ctx, project, card, "session", `no session for ${card} on ${machine}`);
}

/** The rules of one row; a gone or blocked row of a session with nothing pending. */
async function actOnRow(
  ctx: TickCtx,
  project: string,
  row: Row,
  flags: FlagWritten[],
): Promise<void> {
  const attention = row.attention;
  if (attention !== "gone" && attention !== "blocked") return;
  const card = text(row.card_id);
  const machine = text(row.machine);
  if (card === null || machine === null) throw new Error("scan row has no card_id or machine");
  if (noEngineerExpected(ctx, card)) return;
  if (keepGoneVerifier(ctx, row, card, machine)) return;
  const session = rowSession(ctx, card, machine);
  if (session === undefined) {
    noRowSession(ctx, project, card, machine);
    return;
  }
  const blocked = attention === "blocked" ? blockOf(ctx.store, card, session.session_id) : null;
  const cap =
    blocked !== null &&
    (isCapRefusal(blocked.operation) || isCapFail(ctx, card, blocked.operation, blocked.block));
  if (
    unreadHolds(ctx.store, row, session, cap) ||
    ctx.store.hasCardDone(card) ||
    session.status !== "gone"
  )
    return;
  // A Done card's session is never resumed or flagged; an unreadable card is left alone too.
  if (await cardIsDone(ctx, project, card)) return;
  if (attention === "gone")
    return goneRow(ctx, project, session, ownRow(row, session), card, flags);
  return blockedRow(ctx, project, session, row, card, flags);
}

/** Why a start rule did not run in a pass; the closed list of `tick.start-skipped`. */
type StartSkip =
  | "slot-wait"
  | "day-cap"
  | "ranked-resume"
  | "winner-held"
  | "auto-spawn-off"
  | "budget-ended"
  | "rows-unread";

/**
 * Writes the one `tick.start-skipped` of a start rule for the project in this pass. It reads no
 * tracker and makes no outside call, so it also runs after the share has ended.
 */
function skipStart(
  ctx: TickCtx,
  project: string,
  written: Set<string>,
  rule: "fillStranded" | "rankedStart" | "fillSlots",
  reason: StartSkip,
): void {
  if (written.has(rule)) return;
  written.add(rule);
  try {
    ctx.store.appendEvent(
      "tick.start-skipped",
      reason === "slot-wait"
        ? { project, rule, reason, waiting: waitingRecord(ctx, project) }
        : { project, rule, reason },
    );
  } catch (e) {
    recordError(ctx, project, null, "record", e);
  }
}

/** Starts the ranked ready cards once no blocked Engineer waits for a slot; else records why not. */
async function startRankedCards(
  ctx: TickCtx,
  project: string,
  cards: string[],
  skip: (reason: StartSkip) => void,
  work: RankedWork,
): Promise<void> {
  for (const card of cards.splice(0)) {
    if (waitingFor(ctx, project).size > 0) return skip("slot-wait");
    if (budgetEnded(ctx)) return skip("budget-ended");
    await guarded(ctx, project, "spawn", "rankedStart", () =>
      startWinner(ctx, project, card, work),
    );
  }
}

/** What the start phase hands to the maintenance phase of the same project and pass. */
export interface StartCarry {
  readonly flags: FlagWritten[];
  /** The rows the scan read; null after a scan error. */
  readonly rows: Row[] | null;
  /** The shared card list of the pass. */
  readonly listOnce: typeof listCards;
  /** Discards the shared list, before a tracker mutation. */
  readonly forgetList: () => void;
}

/** The rules of one project in pass order: starts, own-share steps, maintenance. */
export async function produceRules(project: string, ctx: TickCtx): Promise<FlagWritten[]> {
  const carry = await produceStarts(project, ctx);
  await produceOwnShares(project, ctx, carry);
  return produceMaintenance(project, ctx, carry);
}

/**
 * The start phase of a project's pass: the scan, every stop rule, and every rule that starts or
 * resumes a card, up to and with `fillSlots`. A skipped start rule writes `tick.start-skipped`.
 */
export async function produceStarts(
  project: string,
  ctx: TickCtx,
  flags: FlagWritten[] = [],
): Promise<StartCarry> {
  const skipped = new Set<string>();
  waitingFor(ctx, project).clear();
  // The scan is a named step of the project: held alone when it fails in a row, and a throw
  // never ends the rules after it. A skipped or failed scan leaves `rows` null, and so does a
  // pass whose budget has ended: the start rules then skip with `budget-ended`.
  const read: { rows: Row[] | null } = { rows: null };
  if (!budgetEnded(ctx))
    await heldStep(
      ctx,
      "readRows",
      project,
      async () => {
        read.rows = await timed(ctx, "readRows", project, () => readRows(project, ctx));
      },
      (e) => recordError(ctx, project, null, "row", e),
    );
  const rows = read.rows;
  // Stops come first, so a slot they free goes to a resume before it goes to a new spawn.
  await guarded(ctx, project, "stop", "stopFinished", () => stopFinished(ctx, project, rows ?? []));
  await guarded(ctx, project, "stop", "stopLanded", () => stopLanded(ctx, project));
  await guarded(ctx, project, "stop", "stopIdleNoWork", () => stopIdleNoWork(ctx, project));
  // A card that waits on the owner is stopped and held before any nudge, resume or start.
  await guarded(ctx, project, "stop", "holdOwnerNeeds", () =>
    holdOwnerNeeds(ctx, project, resumeStep),
  );
  // An Engineer that stated a wait is stopped, so its slot is free while the card waits.
  await guarded(ctx, project, "stop", "stopWaiting", () => stopWaiting(ctx, project));
  // A stopped session whose typed condition holds now is resumed, whatever record exists.
  // A card that a red main held and a green main released continues by itself.
  await guarded(ctx, project, "stop", "resumeCleared", async () => {
    await resumeCleared(ctx, project, resumeStep);
    await resumeReleased(ctx, project, (at, message) =>
      resumeStep(ctx, project, { ...at, released: true }, message, "message"),
    );
  });
  // Let completed work hand off before an idle reminder clears its idle mark.
  await guarded(ctx, project, "stop", "nudgeIdleEngineer", () => nudgeIdleEngineer(ctx, project));
  await guarded(ctx, project, "stop", "stopIdleEngineer", () => stopIdleEngineer(ctx, project));
  await guarded(ctx, project, "stop", "stopNoProgress", () => stopNoProgress(ctx, project));
  await guarded(ctx, project, "stop", "recoverReviewed", () =>
    recoverReviewed(ctx, project, (at, s, message) => resumeAfterVerification(ctx, at, s, message)),
  );
  await guarded(ctx, project, "stop", "handOffVerifierEdits", () =>
    handOffVerifierEdits(ctx, project, (at, s, message) =>
      resumeAfterVerification(ctx, at, s, message),
    ),
  );
  await guarded(ctx, project, "stop", "stopContextLimit", () => stopContextLimit(ctx, project));
  // Share a successful list for this pass; discard it before any tracker mutation.
  let listed: Awaited<ReturnType<typeof listCards>> | undefined;
  // The shared list also keeps the focus read of its one tracker call, for the caller that asks.
  let listedFocus: FocusRead | undefined;
  const listOnce: typeof listCards = async (cache, open, ready, anyMilestone, dropped, focus) => {
    if (!ready && listed?.ok === true) {
      if (focus !== undefined && listedFocus !== undefined) Object.assign(focus, listedFocus);
      return listed;
    }
    const read: FocusRead = { steps: {}, refused: [] };
    const result = await listCards(cache, open, ready, anyMilestone, dropped, read);
    if (!ready && result.ok) {
      listed = result;
      listedFocus = read;
      if (focus !== undefined) Object.assign(focus, read);
    } else if (focus !== undefined) Object.assign(focus, read);
    return result;
  };
  // A gone TL restarts first: no start of any card, stranded or ready, runs without a live one.
  await guarded(ctx, project, "spawn", "restartGoneTl", () => restartGoneTl(ctx, project));
  // The verifier takes the slot of a landed card before a new card can, and the send-back of a
  // failed check comes before any start: one that waits for room keeps its slot (`waitingFor`).
  await guarded(ctx, project, "card", "verifyLanded", () =>
    verifyLanded(ctx, project, (at, s, message, step) =>
      resumeAfterVerification(ctx, at, s, message, step),
    ),
  );
  // The check runs before the rehearsals, which pick a machine by its answer. It covers every project and all running machines: the first project of a pass runs it.
  // Later projects skip the step whole, so the pass writes one `capabilities` phase record.
  if (!capabilityDone.has(ctx)) {
    capabilityDone.add(ctx);
    await guarded(ctx, project, "row", "capabilities", () => capabilityPass(ctx));
  }
  // A waiting rehearsal starts before a new Engineer takes the slot.
  await guarded(ctx, project, "spawn", "rehearsals", () =>
    rehearsals(
      ctx,
      project,
      (request, repo) => startRehearsalSession(ctx, project, request.card, repo, request),
      (row) => stopRehearsal(ctx, project, row),
    ),
  );
  // A started issue with no session row gets its step before any fresh ready issue starts.
  if (budgetEnded(ctx)) skipStart(ctx, project, skipped, "fillStranded", "budget-ended");
  await guarded(ctx, project, "spawn", "fillStranded", async () => {
    if (!autoSpawnEnabled(ctx, project))
      return skipStart(ctx, project, skipped, "fillStranded", "auto-spawn-off");
    if (dayCapHeld(ctx, project))
      return skipStart(ctx, project, skipped, "fillStranded", "day-cap");
    if (waitingFor(ctx, project).size > 0)
      return skipStart(ctx, project, skipped, "fillStranded", "slot-wait");
    await fillStranded(ctx, project, listOnce);
  });
  // The ranked pick comes first: no scan-order resume may take the slot of a higher-ranked card.
  const ranked: RankedWork = { done: false, held: new Set() };
  const rankedReady: string[] = [];
  if (rows !== null)
    await heldStep(
      ctx,
      "resumeRules",
      project,
      () =>
        timed(ctx, "resumeRules", project, async () => {
          const skipRanked = (reason: StartSkip) =>
            skipStart(ctx, project, skipped, "rankedStart", reason);
          if (!dayCapHeld(ctx, project))
            await pickRanked(ctx, project, rankedReady, skipRanked, ranked);
          // The ranked ready cards start once the blocked rows have shown whether a blocked Engineer
          // waits for a slot, and before a scan-order resume of a gone row can take one.
          const startRankedReady = () =>
            startRankedCards(ctx, project, rankedReady, skipRanked, ranked);
          await resumeRules(project, ctx, rows, flags, startRankedReady);
          await startRankedReady();
        }),
      (e) => recordError(ctx, project, null, "row", e),
    );
  // A blocked Engineer that waits for a slot has work paid for: no new card starts before it.
  await guarded(ctx, project, "stop", "cardSpendCap", () => cardSpendCap(ctx, project));
  await guarded(ctx, project, "row", "loadUse", async () => loadUse(ctx));
  await guarded(ctx, project, "row", "deferredWake", async () => deferredWake(ctx));
  // Every Todo card gets its check result, whether or not a slot is free or automatic start is on.
  await guarded(ctx, project, "spawn", "checkTodoCards", () =>
    checkTodoCards(ctx, project, listOnce),
  );
  // The gates sit outside the rule, so its phase line says that it ran and a skip is an event.
  const skipSlots = (reason: StartSkip) => skipStart(ctx, project, skipped, "fillSlots", reason);
  // Work that waits for a slot needs a worker too: a skip for its sake must not hold the start back.
  // A slot wait is such work itself; after a ranked resume a ready card must still wait.
  const startWaitingWorker = (waiting: boolean) =>
    guarded(ctx, project, "spawn", "startStoppedWorker", () =>
      startStoppedWorker(ctx, project, listOnce, waiting),
    );
  if (budgetEnded(ctx)) skipSlots("budget-ended");
  else if (rows === null) skipSlots("rows-unread");
  else if (waitingFor(ctx, project).size > 0) {
    skipSlots("slot-wait");
    // The slot wait is checked before the owner gates, so they are checked again here.
    if (autoSpawnEnabled(ctx, project) && !dayCapHeld(ctx, project)) await startWaitingWorker(true);
  } else if (!autoSpawnEnabled(ctx, project)) skipSlots("auto-spawn-off");
  else if (dayCapHeld(ctx, project)) skipSlots("day-cap");
  else if (ranked.done) {
    skipSlots("ranked-resume");
    await startWaitingWorker(false);
  } else {
    await guarded(ctx, project, "spawn", "fillSlots", async () => {
      await fillSlots(ctx, project, undefined, undefined, false, undefined, undefined, ranked.held);
    });
    await guarded(ctx, project, "spawn", "startStoppedWorker", () =>
      startStoppedWorker(ctx, project, listOnce),
    );
  }
  return { flags, rows, listOnce, forgetList: () => (listed = undefined) };
}

/**
 * The steps of a project that run on their own share of the pass: the groom and the finish step.
 * They run before any shared maintenance step, so no shared step can use the time they need; at
 * the floor each writes a `tick.step-skipped` event. The staging deploy step has its own share
 * too, but it runs first of all: see `produceRelease`.
 */
export async function produceOwnShares(
  project: string,
  ctx: TickCtx,
  _carry: StartCarry,
): Promise<void> {
  await guarded(ctx, project, "spawn", "groomPass", () => groomPass(ctx, project), true);
  await guarded(
    ctx,
    project,
    "card",
    "finishLanded",
    () => finishLanded(ctx, ctx.life.clock, project),
    true,
  );
}

/**
 * The staging deploy step of a project, on its own share. It runs before the project walk, so
 * the cost of the landed cards that wait cannot take the time that the release needs.
 */
export async function produceRelease(
  project: string,
  ctx: TickCtx,
  flags: FlagWritten[],
): Promise<void> {
  await guarded(
    ctx,
    project,
    "row",
    "runStagingDeploys",
    () => runStagingDeploys(ctx, project, flags),
    true,
  );
}

/**
 * The maintenance phase of a project's pass: every rule after `fillSlots`. It reads nothing
 * again that the start phase read: it takes its rows, flags and card list from `carry`.
 */
export async function produceMaintenance(
  project: string,
  ctx: TickCtx,
  carry: StartCarry,
): Promise<FlagWritten[]> {
  const { flags, rows, listOnce } = carry;
  // The mark of the first shared step of this project in the pass: the own-share steps are older.
  try {
    ctx.store.appendEvent("tick.maintenance", { project });
  } catch (e) {
    recordError(ctx, project, null, "record", e);
  }
  await guarded(ctx, project, "spawn", "wakeIdleTl", () => wakeIdleTl(ctx, project, rows ?? []));
  await guarded(ctx, project, "spawn", "wakeReadyLow", () => wakeReadyLow(ctx, project));
  await guarded(ctx, project, "spawn", "wakeClearedWaits", async () =>
    wakeClearedWaits(ctx, project),
  );
  await guarded(ctx, project, "spawn", "wakeParentsWithMail", () =>
    wakeParentsWithMail(ctx, project),
  );
  await guarded(ctx, project, "card", "closeParents", () => closeParents(ctx, project));
  await guarded(ctx, project, "row", "symptomPass", () => symptomPass(ctx, project));
  await guarded(ctx, project, "row", "closeoutHandoff", async () => {
    adoptLandedCards(ctx);
    // The verifier rule reads and stores each card first, so the closeout rule reads only what it did not.
    try {
      await landedNoVerifier(ctx, project, flags);
    } finally {
      await closeoutHandoff(ctx, project, flags);
    }
  });
  await guarded(ctx, project, "row", "staleCards", () => staleCards(ctx, project, flags, listOnce));
  // With automatic start off nothing starts, so the order is moot: the blockers wait for this list.
  await guarded(ctx, project, "row", "strandedBlockers", async () => {
    if (!autoSpawnEnabled(ctx, project)) await fillStranded(ctx, project, listOnce);
  });
  // These two rules read the whole host, not the project: the first project of a pass runs each.
  await hostOnce(ctx, "stalePrices", () =>
    guarded(ctx, project, "row", "stalePrices", () => stalePrices(ctx, project)),
  );
  await hostOnce(ctx, "diskUse", () =>
    guarded(ctx, project, "row", "diskUse", () => diskUse(ctx, project)),
  );
  await hostOnce(ctx, "machineHealth", () =>
    guarded(ctx, project, "row", "machineHealth", () => machineHealth(ctx, project)),
  );
  await guarded(ctx, project, "row", "roundSignal", () => roundSignal(ctx, project));
  await guarded(ctx, project, "row", "bunPin", () => bunPin(ctx, project));
  await guarded(ctx, project, "row", "orphanVms", () => orphanVms(ctx, project));
  await guarded(ctx, project, "row", "ciFailures", () => ciFailures(ctx, project));
  await guarded(ctx, project, "row", "stuckMilestone", () =>
    stuckMilestone(ctx, project, flags, listOnce),
  );
  await guarded(ctx, project, "row", "milestoneSetNotices", () =>
    milestoneSetNotices(ctx, project, listOnce),
  );
  await guarded(ctx, project, "row", "idleWork", () => idleWork(ctx, project, flags));
  await guarded(ctx, project, "row", "stoppedWorkerFlags", async () => {
    stoppedWorkerFlags(ctx, project, flags);
    focusSpentFlags(ctx, project, connectionOf(ctx, project)?.focusEpics, flags);
  });
  await guarded(ctx, project, "row", "liftAfterParks", async () => {
    const open = connectionOf(ctx, project);
    if (open !== null) await liftAfterParks(ctx.store, open, project);
    await liftEndedParks(ctx.store, open, ctx.config, project, ctx.life.clock.now());
  });
  await guarded(ctx, project, "row", "parkExpiry", () => parkExpiry(ctx, project));
  await guarded(ctx, project, "row", "tellStaleReaders", async () => tellStaleReaders(ctx));
  await guarded(ctx, project, "row", "remindProposals", async () => remindProposals(ctx, project));
  await guarded(ctx, project, "row", "runVerifyResets", async () => runVerifyResets(ctx));
  await guarded(ctx, project, "row", "syncRelease", () => syncRelease(ctx, project, flags));
  await guarded(ctx, project, "row", "releaseGate", () => releaseGate(ctx, project, flags));
  await guarded(ctx, project, "row", "tellReleaseDue", () => tellReleaseDue(ctx, project));
  await guarded(ctx, project, "row", "launchMatrix", () => launchMatrix(ctx, project));
  await guarded(ctx, project, "row", "tellMatrixResults", () => tellMatrixResults(ctx, project));
  await guarded(ctx, project, "row", "refuseTodo", () => refuseTodo(ctx, project));
  await guarded(ctx, project, "row", "wakeWaitingEngineers", () =>
    wakeWaitingEngineers(ctx, project),
  );
  return flags;
}

/** The steps whose skip each pass has written, by project and step. */
const stepSkips = new WeakMap<object, Set<string>>();

/** Writes one `tick.step-skipped` event for a step that the ended budget stopped; no read, no call. */
function skipStep(
  ctx: TickCtx,
  project: string,
  step: string,
  reason: "budget-ended" | "reserve-floor" | "pass-expired" = "budget-ended",
): void {
  const pass = ctx.calls ?? ctx.tally;
  const written = stepSkips.get(pass) ?? new Set<string>();
  stepSkips.set(pass, written);
  const key = `${project}\0${step}`;
  if (written.has(key)) return;
  written.add(key);
  try {
    ctx.store.appendEvent("tick.step-skipped", { project, step, reason });
  } catch (e) {
    recordError(ctx, project, null, "record", e);
  }
}

/** The time left in the pass and the floor an own-share step must leave; null without a budget. */
export function budgetNow(ctx: TickCtx): { remaining_ms: number | null; floor_ms: number | null } {
  return {
    remaining_ms: ctx.calls?.remainingMs() ?? null,
    floor_ms: ctx.calls?.floorMs() ?? null,
  };
}

/**
 * Writes one `tick.own-step` event for an own-share step: how it ended (`ok`, `error`, `skipped`
 * or `held`) and the time left and the floor when its guard decided. A write that fails is a
 * `record` error.
 */
function recordOwnStep(
  ctx: TickCtx,
  project: string,
  step: string,
  outcome: "ok" | "error" | "skipped" | "held",
  budget: ReturnType<typeof budgetNow>,
): void {
  try {
    ctx.store.appendEvent("tick.own-step", { project, step, outcome, ...budget });
  } catch (e) {
    recordError(ctx, project, null, "record", e);
  }
}

/** The passes (one context each) whose capability check has run: it is not project work. */
const capabilityDone = new WeakSet<object>();

/** The host-wide rules each pass has started. A failed rule stays marked: the next pass tries it again. */
const hostRuleDone = new WeakMap<object, Set<string>>();

/** Runs a host-wide rule for the first project of the pass; a later project skips it whole. */
async function hostOnce(ctx: TickCtx, name: string, run: () => Promise<void>): Promise<void> {
  const done = hostRuleDone.get(ctx) ?? new Set<string>();
  hostRuleDone.set(ctx, done);
  if (done.has(name)) return;
  done.add(name);
  await run();
}

/** Runs one rule; a throw is a `tick.error` and the next rule still runs. */
async function guarded(
  ctx: TickCtx,
  project: string,
  stage: "stop" | "spawn" | "row" | "card",
  name: string,
  rule: () => Promise<void>,
  ownShare = false,
): Promise<void> {
  if (!ownShare && budgetEnded(ctx)) return skipStep(ctx, project, name);
  const budget = ownShare ? budgetNow(ctx) : undefined;
  if (ownShare && ctx.calls?.floorReached() === true) {
    skipStep(ctx, project, name, ctx.calls.expired() ? "pass-expired" : "reserve-floor");
    return recordOwnStep(ctx, project, name, "skipped", budget ?? budgetNow(ctx));
  }
  let ran = false;
  let failed = false;
  // Each rule is a named step of the project: one that fails again and again is held alone.
  await heldStep(
    ctx,
    name,
    project,
    () =>
      timed(ctx, name, project, () => {
        ran = true;
        return rule();
      }),
    (e) => {
      failed = true;
      recordError(ctx, project, null, stage, e);
    },
  );
  if (budget !== undefined)
    recordOwnStep(ctx, project, name, failed ? "error" : ran ? "ok" : "held", budget);
}

/** Acts on one scan row; a deferred row waits for the next pass and an error is recorded. */
async function actRow(
  ctx: TickCtx,
  project: string,
  row: Row,
  flags: FlagWritten[],
  unreachable: Map<string, Row>,
  waits: (row: Row) => void,
): Promise<void> {
  const card = text(row.card_id);
  try {
    storeReach(ctx, row);
    if (row.attention === "unreachable" && card !== null) {
      unreachable.set(card, row);
      ctx.tally.unreachable.push(card);
    } else {
      await actOnRow(ctx, project, row, flags);
    }
  } catch (e) {
    if (e instanceof TickDeferred) {
      waits(row);
      return;
    }
    recordError(ctx, project, card, "row", e);
  }
}

async function resumeRules(
  project: string,
  ctx: TickCtx,
  rows: readonly Row[],
  flags: FlagWritten[],
  afterBlocked: () => Promise<void> = async () => {},
): Promise<void> {
  ctx.tally.rows = rows.length;
  inLane(ctx, "rows");
  const unreachable = new Map<string, Row>();
  // A blocked Engineer is live work: its rows come before gone rows, which use the card reads
  // first. Inside each group the deferred order stays, so every row is read in a few passes.
  // A row the scan did not read this pass says nothing of its session: it stays as stored.
  const read = rows.filter((r) => r.attention !== "not-read");
  const byDeferred = deferredFirst(ctx, read, (r) => text(r.card_id));
  const ordered = [
    ...byDeferred.filter((r) => r.attention === "blocked"),
    ...byDeferred.filter((r) => r.attention !== "blocked"),
  ];
  // A row the pass did not reach, or skipped for lack of share, is first in the next pass.
  const waits = (row: Row) => {
    const card = text(row.card_id);
    if (card !== null && ctx.calls !== undefined && !ctx.calls.deferred.includes(card))
      ctx.calls.deferred.push(card);
    // A blocked row the pass could not classify may need the slot: no new start before it is read.
    if (card !== null && row.attention === "blocked" && !heldAlready(ctx, project, row, card))
      waitingFor(ctx, project).add(card);
  };
  for (const [i, row] of ordered.entries()) {
    if (budgetEnded(ctx)) {
      for (const rest of ordered.slice(i)) waits(rest);
      break;
    }
    if (row.attention !== "blocked") await afterBlocked();
    await actRow(ctx, project, row, flags, unreachable, waits);
  }
  try {
    episodeFlags(ctx, project, flags);
    streakFlags(ctx, project, unreachable, flags);
  } catch (e) {
    recordError(ctx, project, null, "row", e);
  }
}
