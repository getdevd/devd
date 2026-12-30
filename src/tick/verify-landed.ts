import { existsSync } from "node:fs";
import { z } from "zod";
import {
  HQ_MACHINE,
  isInstalledEnvironment,
  type PmvEnvironment,
  standaloneInstall,
} from "../core/config.ts";
import { CardId, cardRef, engineerName, LinearId, storedKey, trackerIdOf } from "../core/ids.ts";
import { addOwnerNeed, unmetOwnerNeeds } from "../core/owner-need.ts";
import { isHeldRefusal } from "../core/provider-hold.ts";
import { repositoryKeyForPath, verifierProject, verifierRepository } from "../core/repositories.ts";
import type {
  EventRow,
  MergedLanding,
  NewestLanding,
  SessionRow,
  SessionUsage,
  Store,
} from "../core/store.ts";
import { unreadableSecretName } from "../core/verifier-secrets.ts";
import { mergeOnlyHolds } from "../flow/acceptance.ts";
import {
  buildsFollowUp,
  CRITERIA_TEXT_CAUSE,
  criteriaHashes,
  definedHashes,
  failedRounds,
  handedToTl,
  idleVerificationPause,
  recordVerifyStarted,
} from "../flow/rounds.ts";
import { healthOf } from "../machines/health.ts";
import {
  environmentShows,
  readSurfaces,
  repoEnvironment,
  type Shown,
  type SurfaceRead,
} from "../pmv/landed-env.ts";
import {
  currentVerificationVerdict,
  membersWithoutVerdict,
  type ReleaseCard,
  releaseSessionOf,
  runStart,
  verifierOf,
} from "../pmv/members.ts";
import { cardHostsOnHq, cardRecords, waivedReasons } from "../pmv/pmv.ts";
import { type OpenRequest, resultOf } from "../pmv/rehearsal.ts";
import { hasPostDeploy, storedVerifierCriteria } from "../pmv/report.ts";
import { fetchGet } from "../pmv/web-version.ts";
import {
  type AutomaticAttempt,
  inAutomaticFill,
  startNeedsLead,
} from "../sessions/automatic-admission.ts";
import { entryLines, failureText, stopSessionLocked } from "../sessions/lifecycle.ts";
import { hasLocalSupervisor } from "../sessions/local-supervisor.ts";
import { ADMISSION_DEFERRED } from "../sessions/spawn.ts";
import { DEVD_UPDATED_REFUSAL } from "../sessions/versions.ts";
import { bringToTip } from "../sessions/worktrees.ts";
import {
  commentCard,
  describeCardError,
  keyIn,
  readStartOrder,
  type StartOrderRead,
} from "../trackers/cards.ts";
import { compareStart, type Rankable } from "../trackers/rank.ts";
import { moveStage } from "../trackers/stage.ts";
import { openFindingBlocker } from "./blocker.ts";
import { TickCallError, TickDeferred } from "./calls.ts";
import { type CardNeeds, cardNeeds, lacks, machineFits, runningMachines } from "./capabilities.ts";
import { capabilityNote, UNRESOLVED_BLOCKER } from "./capability.ts";
import { clearCause, openEpisode, recordCheck } from "./cause-backoff.ts";
import { deployGroup, deployOf, dueDecision, lastRun } from "./deploy-run.ts";
import { checkHolds, pendingCards } from "./done.ts";
import {
  automaticSpawnArgs,
  connectionOf,
  liveTl,
  NAMED_HOST_FAULT,
  NO_FIT_REFUSED,
  placementSeen,
  WAITS,
  waitForFit,
} from "./finish.ts";
import { gateJob, pinnedArgs, startMachines } from "./job-gate.ts";
import { openWaitStops, verifierWaits } from "./open-wait.ts";
import { activeParks, isParked, parkText } from "./park.ts";
import {
  clearOnceError,
  installedVersionOnce,
  messageOf,
  observeCardFailure,
  oncePerPass,
  recordAct,
  recordError,
  recordErrorOnce,
  type TickCtx,
} from "./pass.ts";
import { runningPreflights } from "./preflight.ts";

/** The failed verifier rounds after which the card goes to the TL and the Engineer is not resumed. */
export const MAX_ROUNDS = 3;
/** The verifier starts one landing may use: a run that ends with no verdict and no ask is a start, not a round. */
/** The verifiers that may run on HQ at once when the config sets no `hq_verifier_slots`. */
const DEFAULT_HQ_VERIFIER_SLOTS = 1;
const MAX_STARTS = 3;

const NO_USAGE: SessionUsage = {
  input_tokens: 0,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  output_tokens: 0,
};

/** Sends the failing criteria to the card's Engineer, resuming it. Records the act `key` on success. */
export type ResumeEngineer = (
  project: string,
  s: { session: SessionRow; card: string; key: string },
  message: string,
  /** Runs once, after the last check of the resume, right before the session restarts; returns text for the message end. */
  step?: () => Promise<string>,
) => Promise<void>;

export { currentVerificationVerdict };

/** True while the card has a running verifier, or one stopped for a wait that a resume will end. */
const verifierHeld = (ctx: TickCtx, card: string): boolean => {
  if (verifierOf(ctx.store, card) !== undefined || verifierWaits(ctx, card)) return true;
  const shared = releaseSessionOf(ctx.store, card);
  return shared !== null && openWaitStops(ctx).has(shared);
};

/** The cards of one installed release that one verifier session verifies, oldest landing first. */
type ReleasePlan = {
  readonly release: string;
  readonly repo: string;
  readonly cards: readonly (ReleaseCard & { readonly wanted: readonly number[] })[];
};

/** The card's newest Engineer session that is not a verifier. */
function engineerOf(store: Store, card: string): SessionRow | undefined {
  return store
    .sessionsNamed(engineerName(storedKey(card)))
    .filter((r) => r.verifier !== true)
    .at(-1);
}

const seen = (store: Store, card: string, kind: string, commit: string): boolean =>
  store.landedEventsOfKind(card, kind).some((e) => e.data.commit === commit);

/**
 * A CANNOT_JUDGE verdict opens one blocker on the card, with the criterion numbers and the
 * verifier's reasons. No verifier runs again for this commit: a person reopens it, waives the
 * criteria, corrects the card text or lands the card again. No failed round is used and the
 * Engineer is not resumed.
 */
export function openCannotJudgeBlocker(
  ctx: TickCtx,
  project: string,
  card: string,
  commit: string,
): void {
  const lines = entryLines(ctx.store, card, commit, "CANNOT_JUDGE");
  const note = capabilityNote(ctx, card, commit);
  const head = `pmv ${card} ${commit.slice(0, 12)}: the verifier could not judge these criteria.`;
  const answers = `Answer one of: devd pmv reopen --card ${card} --reason "<what changed>" to order the verifier again after the cause is fixed; correct the criterion through spec review; or devd pmv waive --card ${card} --criterion <n> --reason "<why>".`;
  const detail =
    note?.kind === "unresolved"
      ? `${head} ${UNRESOLVED_BLOCKER}. The build card ${note.cards.join(", ")} is not an id that the tracker knows, so devd cannot link it.\n${lines.join("\n")}\n${answers}`
      : note?.kind === "files"
        ? `${head} A test environment is missing. devd files one build card for it, links it as a blocker of this card and orders the verifier again when that card is Done. Nothing is asked of you.\n${lines.join("\n")}`
        : note?.kind === "done"
          ? `${head} The build card ${note.cards.join(", ")} was Done, devd ordered the verifier again once, and the criteria still cannot run. No failed round was used and no verifier runs again until a corrected criterion passes its text review.\n${lines.join("\n")}\n${answers}`
          : `${head} No failed round was used, the Engineer was not resumed and no verifier runs again until a corrected criterion passes its text review; then devd starts one by itself.\n${lines.join("\n")}\n${answers}`;
  openFindingBlocker(ctx.store, project, {
    card,
    cause: "criteria cannot be judged",
    check: { kind: "verifier-moved" },
    detail,
  });
}

/** Stops the verifier session of the card; its checkout stays until the landing is settled. False when the stop failed. */
async function stopVerifier(ctx: TickCtx, project: string, row: SessionRow): Promise<boolean> {
  const stopped = await stopSessionLocked(row.session_id, ctx.life, "stop", "tick", "tick", {
    name: "verify-stop",
    why: `a verdict of this card is newer than the start of the verifier (${new Date(runStart(row)).toISOString()})`,
  });
  if (!stopped.ok)
    recordError(ctx, project, row.card_id, "stop", `stop failed: ${stopped.error.kind}`);
  else
    recordAct(ctx, project, {
      key: `verify-stop:${row.session_id}`,
      card: row.card_id ?? "",
      session: row.session_id,
      action: "stop",
    });
  return stopped.ok;
}

/** Stops a rehearsal session whose report is stored; true when it stopped. */
export async function stopRehearsal(
  ctx: TickCtx,
  project: string,
  row: SessionRow,
): Promise<boolean> {
  const stopped = await stopSessionLocked(row.session_id, ctx.life, "done", "tick", "tick", {
    name: "rehearsal-stop",
    why: "the report of this rehearsal is stored",
  });
  if (!stopped.ok)
    recordError(ctx, project, row.card_id, "stop", `stop failed: ${stopped.error.kind}`);
  else
    recordAct(ctx, project, {
      key: `rehearsal-stop:${row.session_id}`,
      card: row.card_id ?? "",
      session: row.session_id,
      action: "stop",
    });
  return stopped.ok;
}

/**
 * True when the running verifier `row` has a PASS that `currentVerificationVerdict` accepts for
 * the commit of its own `verify.started` event, and no wait of the verifier is open.
 */
function hasFinishingPass(ctx: TickCtx, row: SessionRow, card: string): boolean {
  const started = ctx.store.eventWhere(
    "verify.started",
    { card, session: row.session_id },
    "newest",
  );
  const commit = started?.data.commit;
  if (typeof commit !== "string") return false;
  const verdict = currentVerificationVerdict(ctx.store, card, commit, row);
  return (
    verdict?.verdict === "PASS" &&
    !verifierWaits(ctx, card) &&
    membersWithoutVerdict(ctx.store, row).length === 0
  );
}

/**
 * Ends each running verifier that `hasFinishingPass` names: the row moves to ended/done and its
 * unit is stopped, in the same pass. A verdict for another commit, an older one or one that a
 * reopen voided does not end it.
 */
export async function endFinishedVerifiers(ctx: TickCtx): Promise<void> {
  for (const row of ctx.store.listSessions()) {
    const card = row.card_id;
    if (row.verifier !== true || row.state !== "running" || card === null) continue;
    try {
      if (!hasFinishingPass(ctx, row, card)) continue;
      const moved = ctx.store.moveSession(row.session_id, row.seq, "ended", "done", "verdict");
      if (moved.seq === row.seq) continue;
      const stopped = await stopSessionLocked(row.session_id, ctx.life, "stop", "tick", "tick", {
        name: "verify-done",
        why: "the verdict of this card is PASS for the commit of the start of the verifier",
      });
      // A unit that is already gone needs no stop.
      if (!stopped.ok && stopped.error.kind !== "refused")
        recordError(ctx, row.project ?? "", card, "stop", `stop failed: ${stopped.error.kind}`);
    } catch (e) {
      recordError(ctx, row.project ?? "", card, "stop", e);
    }
  }
}

/**
 * A FAIL is new work for a session that was given up on, or refused by the tick: the give-up and
 * the refusal count are reset once for each card and landing commit, on any machine. A second
 * give-up or refusal run for the same commit stays.
 */
function clearGiveUpOnce(store: Store, session: SessionRow, card: string, commit: string): void {
  if (!store.resumeGaveUp(session.session_id) && store.resumeBackoff(session.session_id) === null)
    return;
  if (seen(store, card, "resume.reset", commit)) return;
  store.resetResumeCount(session.session_id, { card, commit });
}

/** Moves an `in_review` card to `in_progress` for a verdict that sends it back. */
async function reopenStage(ctx: TickCtx, project: string, card: string): Promise<void> {
  const open = connectionOf(ctx, project);
  if (open === null || ctx.store.cardStage(keyIn(open, card)) !== "in_review") return;
  try {
    const moved = await moveStage(
      { store: ctx.store, clock: ctx.life.clock },
      open,
      card,
      "in_progress",
      "verdict-fail",
      { extra: { actor: "tick" } },
    );
    if (moved.failure !== null)
      recordError(
        ctx,
        project,
        card,
        "card",
        typeof moved.failure === "string" ? moved.failure : describeCardError(moved.failure),
      );
  } catch (e) {
    if (!(e instanceof TickDeferred)) recordError(ctx, project, card, "card", e);
  }
}

/** A failed round: back to the Engineer, or after the last round to the TL. */
async function afterFail(
  ctx: TickCtx,
  project: string,
  card: string,
  commit: string,
  resume: ResumeEngineer,
): Promise<void> {
  if (ctx.store.getPmvVerdict(card, commit)?.verdict === "CANNOT_JUDGE")
    return openCannotJudgeBlocker(ctx, project, card, commit);
  const rounds = failedRounds(ctx.store, card);
  const lines = entryLines(ctx.store, card, commit, "FAIL");
  const short = commit.slice(0, 12);
  if (rounds >= MAX_ROUNDS) {
    if (handedToTl(ctx.store, card) || ctx.tell === undefined) return;
    const text =
      `pmv ${card} ${short}: failed verifier round ${rounds} of ${MAX_ROUNDS}. ` +
      `The Engineer is not resumed. Failed criteria:\n${lines.join("\n")}\n` +
      `Decide: devd pmv waive --card ${card} --criterion <n> --reason "<why>", or rewrite the check, ` +
      `or split the work; then devd pmv reopen --card ${card} --reason "<what changed>" starts a new round.`;
    const told = await ctx.tell(
      ["tell", `tl:${project}`, text],
      undefined,
      undefined,
      "pmv-round-cap",
    );
    if (told.exitCode !== 0) {
      recordError(ctx, project, card, "record", `tell tl failed (exit ${told.exitCode})`);
      return;
    }
    ctx.store.appendEvent("verify.handed", { card, commit, rounds });
    return;
  }
  if (seen(ctx.store, card, "verify.sent-back", commit)) return;
  const session = engineerOf(ctx.store, card);
  const noSession = `${card} has no Engineer session to send back to`;
  if (session === undefined) {
    recordErrorOnce(ctx, project, card, "resume", noSession);
    return;
  }
  clearOnceError(ctx, card, noSession);
  // A FAIL opens the work again: an `in_review` card holds its Engineer and shows no open work.
  await reopenStage(ctx, project, card);
  // A running Engineer is already at work and a resume refuses it: the send-back waits for it to end.
  if (session.status !== "gone") return;
  // The Engineer may wait for a condition that the verdict answers: the verdict ends that wait.
  const waiting = openWaitStops(ctx).get(session.session_id);
  if (waiting !== undefined)
    ctx.store.appendEvent("tick.stop-closed", {
      stop: waiting.id,
      session: waiting.session,
      card: waiting.card,
      reason: "verdict-fail",
    });
  clearGiveUpOnce(ctx.store, session, card, commit);
  await sendBack(ctx, project, { card, commit, rounds, short, lines }, session, resume);
}

/** One attempt to resume the Engineer with the failed criteria; the resume updates the worktree. */
async function sendBack(
  ctx: TickCtx,
  project: string,
  f: { card: string; commit: string; rounds: number; short: string; lines: readonly string[] },
  session: SessionRow,
  resume: ResumeEngineer,
): Promise<void> {
  const { card, commit, rounds, short, lines } = f;
  const key = `verify-back:${card}:${commit}`;
  const attempt = { gitCalls: 0 };
  const startedAt = ctx.life.clock.now();
  const message = failureText(
    `devd verifier: round ${rounds} of ${MAX_ROUNDS} failed at ${short}.`,
    lines,
  );
  // The update of the worktree runs inside the resume, after its checks and the wake.
  const update = async (): Promise<string> => {
    const stale = await bringKeptToTip(ctx, session, attempt);
    return stale === null ? "" : ` The worktree was not rebased onto the default branch: ${stale}.`;
  };
  ctx.resumed.held = null;
  await resume(project, { session, card, key }, message, update);
  const resumed = ctx.store.hasTickAct(key);
  ctx.logger?.log({
    kind: "send_back",
    version: ctx.version,
    card,
    session: session.session_id,
    machine: session.machine,
    started_at: startedAt,
    git_calls: attempt.gitCalls,
    outcome: resumed ? "resumed" : "held",
    reason: resumed ? null : (ctx.resumed.held ?? "not resumed"),
  });
  if (resumed) ctx.store.appendEvent("verify.sent-back", { card, commit, round: rounds });
  else if (isParked(ctx.store, card, project, ctx.config))
    await tellParkedFail(ctx, project, card, commit, rounds, lines);
}

/** The start of the notice, stable per card, commit and round: the stored message is the once-record. */
const parkedFailHead = (card: string, commit: string, round: number): string =>
  `pmv ${card} ${commit.slice(0, 12)} round ${round}:`;

/** A park drops the send-back with no act: the card's TL hears of the FAIL once per commit and round. */
async function tellParkedFail(
  ctx: TickCtx,
  project: string,
  card: string,
  commit: string,
  round: number,
  lines: readonly string[],
): Promise<void> {
  if (ctx.tell === undefined) return;
  const to = `tl:${project}`;
  const head = parkedFailHead(card, commit, round);
  if (ctx.store.newestMessageWithPrefix(to, head) !== null) return;
  const park = activeParks(ctx.store, project).get(card);
  const text =
    `${head} failed verifier round ${round} of ${MAX_ROUNDS}, ` +
    `and the Engineer was not resumed because the card is ${park === undefined ? "parked" : parkText(park)}. ` +
    `Failed criteria:\n${lines.join("\n")}\n` +
    "Lift the park, or resume the Engineer with --override.";
  const sent = await ctx.tell(["tell", to, text], undefined, undefined, "pmv-parked-fail");
  if (sent.exitCode !== 0)
    recordError(ctx, project, card, "record", `tell tl failed (exit ${sent.exitCode})`);
}

/**
 * Brings the kept worktree of the card's Engineer to the default branch tip; the resume runs it, just before the
 * session restarts. Returns null when it is there, else why it was not rebased. A worktree that is
 * gone is made again by the resume itself.
 */
async function bringKeptToTip(
  ctx: TickCtx,
  session: SessionRow,
  attempt: { gitCalls: number },
): Promise<string | null> {
  const row =
    session.card_id === null ? null : ctx.store.getWorktree(session.card_id, session.machine);
  const git = session.machine === "hq" ? ctx.life.git : ctx.life.gitOn?.(session.machine);
  if (row === null || git === undefined) return null;
  if (session.machine === "hq" && !existsSync(row.path)) return null;
  // The count is of this update only: it comes from the runner that the update itself uses.
  const counted: typeof git = (req) => {
    attempt.gitCalls += 1;
    return git(req);
  };
  return bringToTip(row, counted);
}

/** The first message of a verifier: what to check, where, and which round it is. */
function firstMessageOf(
  card: string,
  commit: string,
  wanted: readonly number[],
  round: number,
  environment: string,
): string {
  return (
    `Verify the landed card ${card}. Landed commit: ${commit}. This is round ${round} of ${MAX_ROUNDS}. ` +
    `Landed environment: ${environment}. ` +
    `Your criteria: ${wanted.join(", ")}. Follow your role text.`
  );
}

/** The first message of a release session: each card in walking order with its commit and criteria. */
function releaseMessageOf(plan: ReleasePlan, round: number, environment: string): string {
  const lines = plan.cards.map(
    (c) => `- ${c.card} at ${c.commit}, criteria ${c.wanted.join(", ")}`,
  );
  return (
    `Verify the cards that landed in release ${plan.release}, in this order. This is round ${round} of ${MAX_ROUNDS} for the first card. ` +
    `Landed environment: ${environment}.\n${lines.join("\n")}\n` +
    "Report each card with its own devd pmv report --card <card>, as soon as you have judged it. " +
    "A FAIL of one card does not fail the others. " +
    "Run devd done only when every card of the list has a report: the call refuses and names the cards that lack one. " +
    "Follow your role text."
  );
}

/** The prompt of a verifier start: the facts of a run that ended, then the first message. */
function startMessageOf(
  carried: string | null,
  one: {
    card: string;
    commit: string;
    wanted: readonly number[];
    round: number;
    environment: string;
  },
  release: ReleasePlan | undefined,
): string {
  const first =
    release === undefined
      ? firstMessageOf(one.card, one.commit, one.wanted, one.round, one.environment)
      : releaseMessageOf(release, one.round, one.environment);
  return `${carried === null ? "" : `${carried} `}${first}`;
}

/** The fields of one `verify.ended` row. */
type Ended = {
  readonly id: number;
  readonly session: string;
  readonly runStart: number;
  readonly seconds: number;
  readonly exitReason: string | null;
  readonly stopActor: string | null;
};

const endedOf = (e: EventRow): Ended => ({
  id: e.id,
  session: String(e.data.session),
  runStart: Number(e.data.run_start),
  seconds: Number(e.data.seconds),
  exitReason: typeof e.data.exit_reason === "string" ? e.data.exit_reason : null,
  stopActor: typeof e.data.stop_actor === "string" ? e.data.stop_actor : null,
});

/** The runs of this landing that ended with no verdict, since the TL last reopened the card. */
function endedRuns(store: Store, card: string): Ended[] {
  const floor = store.cardEventsOfKind(card, "verify.reopened").at(-1)?.id ?? 0;
  return store
    .landedEventsOfKind(card, "verify.ended")
    .filter((e) => e.id > floor)
    .map(endedOf);
}

/** True for a run that ended by itself: devd, a lead and the operator did not stop it. */
const endedByItself = (r: Ended): boolean => r.exitReason === null && r.stopActor === null;

/** What a verifier is told after its run ended by itself; built from the stored facts only. */
function continuationText(card: string, commit: string, seconds: number): string {
  return (
    `Your last run for ${card} at ${commit.slice(0, 12)} ended after ${seconds} s with no verdict. ` +
    "The command that was running may have ended your session: do not run it the same way again. " +
    "Report one entry for each of your criteria now. " +
    "If a criterion's own command ends the session, give that criterion FAIL with the command as evidence."
  );
}

/** Tells the TL once that the verifier ended `runs.length` times with no verdict and no ask. */
async function tellStuck(
  ctx: TickCtx,
  project: string,
  card: string,
  commit: string,
  runs: readonly Ended[],
) {
  if (seen(ctx.store, card, "verify.stuck", commit)) return;
  // A parked card raises no blocker, as in observeCardFailure: the park is the answer.
  if (isParked(ctx.store, card, project, ctx.config)) return;
  const lines = runs.map(
    (r, i) =>
      `- run ${i + 1}: ended after ${r.seconds} s, exit reason ${r.exitReason ?? "none"}${r.stopActor === null ? "" : `, stopped by ${r.stopActor}`}`,
  );
  const opened = openFindingBlocker(ctx.store, project, {
    card,
    cause: "verifier-stuck",
    check: { kind: "verifier-moved" },
    detail: `pmv ${card} ${commit.slice(0, 12)}: the verifier ended ${runs.length} times at ${commit.slice(0, 12)} with no verdict and no ask; check it by hand.\n${lines.join("\n")}`,
  });
  if (opened) ctx.store.appendEvent("verify.stuck", { card, commit });
}

/**
 * Records how the newest verifier run of the landing ended, once per run (session and run start).
 * A run counts when its session is gone, no verdict came after its start, and nothing explains
 * the end: no unanswered ask, and (the caller checked) no wait stop and no idle pause.
 */
function recordEnded(ctx: TickCtx, card: string, commit: string): void {
  // The session of the newest start: the card's own for a lead, the release session for a member.
  const started = ctx.store.landedEventsOfKind(card, "verify.started").at(-1);
  const named = started?.data.session;
  if (started === undefined || typeof named !== "string") return;
  const row = ctx.store.getSession(named);
  if (row === null || row.verifier !== true || row.status !== "gone") return;
  const at = runStart(row);
  if (ctx.store.eventExists("verify.ended", { card, session: row.session_id, run_start: at }))
    return;
  // A report after the run start is the run's own, even if a reopen has since made it old.
  if ((ctx.store.getPmvVerdict(card, commit)?.at ?? 0) > at) return;
  if (ctx.store.unansweredAsksFrom([row.name]).length > 0) return;
  const exit = ctx.store.eventWhere("session.exit", { session: row.session_id }, "newest");
  const end = exit !== null && exit.at >= at ? exit.at : ctx.life.clock.now();
  ctx.store.appendEvent("verify.ended", {
    card,
    commit,
    seq: typeof started.data.seq === "number" ? started.data.seq : 0,
    session: row.session_id,
    run_start: at,
    seconds: Math.round((end - at) / 1000),
    exit_reason: row.exit_reason,
    stop_actor: row.stop_actor ?? null,
  });
}

/**
 * Resumes the verifier session whose newest run ended by itself, with the facts of its end.
 * True when the resume stored its act (now or before); false (the caller spawns) on any other outcome.
 */
async function continueVerifier(
  ctx: TickCtx,
  project: string,
  card: string,
  last: Ended,
  text: string,
  resume: ResumeEngineer,
): Promise<boolean> {
  const session = ctx.store.getSession(last.session);
  const key = `verify-continue:${last.session}:${last.runStart}`;
  // The act is stored only by a resume that took effect: this run already has its continuation.
  if (ctx.store.hasTickAct(key)) return true;
  if (session === null || session.status !== "gone") return false;
  if (session.machine === "hq" && hqVerifierWaits(ctx, project, card)) return true;
  try {
    await resume(project, { session, card, key }, text);
  } catch (e) {
    if (e instanceof TickDeferred) throw e;
    recordErrorOnce(ctx, project, card, "resume", `the verifier resume failed: ${messageOf(e)}`);
    return false;
  }
  return ctx.store.hasTickAct(key);
}

/** Names the landed environment for the verifier: its kind and where it is. */
export function describeEnvironment(
  env: PmvEnvironment | undefined,
  version: string | null,
  surfaces: readonly SurfaceRead[] = [],
  commit?: string,
  project?: string,
): string {
  if (env === undefined) return "none is configured; report what you cannot check";
  if (isInstalledEnvironment(env)) {
    const check =
      commit === undefined || project === undefined
        ? ""
        : `\nDeploy check (exit 0 means deployed): \`devd release status --project ${project} --commit ${commit}\``;
    return `the devd installed on this host (version ${version ?? "unreadable"})${check}`;
  }
  const more = surfaces
    .filter((r) => r.name !== env.name)
    .map((r) => `; surface ${r.name} ${r.base_url}`);
  return `web environment ${env.base_url}${more.join("")}`;
}

/** The config gap that leaves the environment unable to say what it runs; null when it has none. */
function configGap(env: PmvEnvironment | undefined, repo: string): { cause: string } | null {
  if (env === undefined) return { cause: `no pmv_environment for ${repo}` };
  if (isInstalledEnvironment(env) || env.version_path !== undefined) return null;
  return { cause: `pmv_environment ${env.name} has no version_path` };
}

/** Tells the TL once per card and commit that the repo config cannot say what staging runs. */
async function tellConfigGap(
  ctx: TickCtx,
  project: string,
  card: string,
  commit: string,
  cause: string,
  repo: string,
) {
  if (seen(ctx.store, card, "verify.config-gap", commit)) return;
  const opened = openFindingBlocker(ctx.store, project, {
    card,
    cause: "verifier-config-gap",
    check: { kind: "config-gap", repo },
    detail: `pmv ${card} ${commit.slice(0, 12)}: no verifier starts, because ${cause}. Set version_path in the pmv_environment of the repo config, or no_version_page: true when it has none.`,
  });
  if (opened) ctx.store.appendEvent("verify.config-gap", { card, commit, cause });
}

/** How long a card waits for a deploy before the team lead is told (ms). */
const WAIT_LONG_MS = 60 * 60_000;

/** Tells the TL once per card and commit that a verifier has waited long for a deploy. */
async function tellWaitLong(
  ctx: TickCtx,
  project: string,
  card: string,
  commit: string,
  state: string,
  repo: string,
) {
  if (seen(ctx.store, card, "verify.wait-long", commit)) return;
  const opened = openFindingBlocker(ctx.store, project, {
    card,
    cause: "verifier-wait-long",
    check: { kind: "deploy-shown", repo, commit },
    detail: `pmv ${card} ${commit.slice(0, 12)}: no verifier has started for 60 minutes. ${state}; landed commit ${commit}. devd keeps reading and starts the verifier when the deploy shows it.`,
  });
  if (opened) ctx.store.appendEvent("verify.wait-long", { card, commit });
}

/** What the read of this pass found, in words for the team lead. */
function waitState(read: EnvironmentRead, cause: string | null): string {
  const failing = read.surfaces.find((r) => r.shown !== "yes");
  const shown = read.shown;
  if (read.readError !== null)
    return `the landed files could not be read: no reply (${read.readError})`;
  if (failing === undefined) return `no reply (${cause ?? "the read said nothing"})`;
  if (failing.url === null) return `${failing.name}: ${failing.why ?? cause ?? "no version page"}`;
  const served =
    shown === "unknown" || failing.line === null
      ? `no reply (${failing.why ?? "the page named no commit"})`
      : failing.line;
  return `${failing.name} ${failing.url} serves ${served}`;
}

/** What the environment showed of the landing in this pass. */
type EnvironmentRead = {
  readonly shown: Shown;
  /** The surfaces read; empty for an installed devd or a failed landed-files read. */
  readonly surfaces: SurfaceRead[];
  /** Why the landed files could not be read; null when they were, or none were needed. */
  readonly readError: string | null;
  /** The installed devd version the answer was read for; null for a web environment or a failed read. */
  readonly version: string | null;
};

const fetchedOnce = (() => {
  const once = oncePerPass<void>();
  return (ctx: TickCtx, repo: string, read: () => Promise<void>) =>
    once(ctx, `fetch:${repo}`, read);
})();

const dueOnce = (() => {
  const once = oncePerPass<boolean>();
  return (ctx: TickCtx, project: string, read: () => Promise<boolean>) =>
    once(ctx, `release-due:${project}`, read);
})();

/** The installed version to ask about: the installed devd's, not this process's; null when unreadable. */
async function installedVersionOf(
  ctx: TickCtx,
): Promise<{ version: string | null; why: string | null }> {
  if (ctx.seams.installedVersion === undefined) return { version: ctx.version, why: null };
  try {
    // One read per pass: every card of the walk and the release step share it, failed or not.
    const version = await installedVersionOnce(ctx);
    return { version, why: version === null ? "installed version unreadable" : null };
  } catch (e) {
    if (e instanceof TickCallError && e.deferral) throw new TickDeferred(messageOf(e));
    return { version: null, why: messageOf(e) };
  }
}

/** What the installed devd's tag shows of the landing; `environmentShows` says "unknown" for any failed read. */
async function readInstalled(
  ctx: TickCtx,
  env: PmvEnvironment | undefined,
  repo: string,
  commit: string,
  reads: Parameters<typeof environmentShows>[2],
): Promise<EnvironmentRead> {
  let why: string | null = null;
  // A read that the pass cancelled (budget ended) did not run: it is no answer, so it must not
  // be filed as "unknown" (a failed read) or "no".
  let cancelled: TickCallError | null = null;
  const failed = (e: unknown): never => {
    why = messageOf(e);
    if (e instanceof TickCallError && e.deferral) cancelled = e;
    throw e;
  };
  const installed =
    env === undefined ? { version: ctx.version, why: null } : await installedVersionOf(ctx);
  why = installed.why;
  const seam = ctx.seams.inTag;
  const deployedSeam = ctx.seams.deployed;
  const watched = {
    ...reads,
    ...(deployedSeam === undefined
      ? {}
      : {
          deployed: async (r: string, c: string, v: string) => {
            try {
              const got = await deployedSeam(r, c, v);
              if (got.shown === "unknown") why = got.reason;
              return got;
            } catch (e) {
              return failed(e);
            }
          },
        }),
    inTag: async (r: string, v: string, c: readonly string[]) => {
      if (seam === undefined) {
        why = "no installed-version read is configured";
        return null;
      }
      try {
        const held = await seam(r, v, c);
        if (held === null) why = `the repo has no tag v${v}`;
        return held;
      } catch (e) {
        return failed(e);
      }
    },
  };
  const { version } = installed;
  const shown =
    version === null ? "unknown" : await environmentShows(env, { repo, commit, version }, watched);
  if (cancelled !== null) throw new TickDeferred(why ?? "the pass budget ended");
  return { shown, surfaces: [], readError: shown === "unknown" ? why : null, version };
}

/** Reads the surfaces that the landing of `commit` needs from the environment. */
async function readEnvironment(
  ctx: TickCtx,
  env: PmvEnvironment | undefined,
  repo: string,
  commit: string,
): Promise<EnvironmentRead> {
  const reads = {
    inTag: async (r: string, v: string, c: readonly string[]) =>
      (await ctx.seams.inTag?.(r, v, c)) ?? null,
    get: ctx.seams.httpGet ?? fetchGet,
    ...(ctx.seams.descends === undefined ? {} : { descends: ctx.seams.descends }),
  };
  if (env === undefined || isInstalledEnvironment(env))
    return readInstalled(ctx, env, repo, commit, reads);
  let changed: readonly string[] | undefined;
  if (env.surfaces !== undefined) {
    try {
      if (ctx.seams.changedPaths === undefined) throw new Error("no changed-paths read");
      changed = await ctx.seams.changedPaths(repo, commit);
    } catch (e) {
      return { shown: "unknown", surfaces: [], readError: messageOf(e), version: null };
    }
  }
  const surfaces = await readSurfaces(env, { repo, commit }, reads, changed);
  return {
    shown: surfaces.find((r) => r.shown !== "yes")?.shown ?? "yes",
    surfaces,
    readError: null,
    version: null,
  };
}

/** How long an "unknown" read is retried before the EM is told (ms); a test may shorten it. */
const UNKNOWN_WINDOW_MS = 20 * 60_000;
/** The test-only setting that replaces `UNKNOWN_WINDOW_MS`, in milliseconds. */
export const UNKNOWN_WINDOW_VAR = "DEVD_TEST_UNKNOWN_READ_MS";

function unknownWindowMs(ctx: TickCtx): number {
  const set = Number(ctx.env[UNKNOWN_WINDOW_VAR]);
  return Number.isFinite(set) && set > 0 ? set : UNKNOWN_WINDOW_MS;
}

/**
 * An "unknown" read is a read that failed, not a "no". Every pass reads again. The first unknown
 * read of a landing starts a window; when it has lasted the bound, the EM is told once, naming the
 * card, the commit, the surface and the error. The card keeps waiting: no gate is skipped.
 */
async function tellUnknownRead(
  ctx: TickCtx,
  at: { project: string; card: string; commit: string; repo: string },
  env: PmvEnvironment | undefined,
  read: EnvironmentRead,
): Promise<void> {
  const { project, card, commit, repo } = at;
  if (seen(ctx.store, card, "verify.unknown-told", commit)) return;
  const first = ctx.store
    .landedEventsOfKind(card, "verify.unknown-read")
    .find((e) => e.data.commit === commit);
  if (first === undefined) {
    ctx.store.appendEvent("verify.unknown-read", { card, commit });
    return;
  }
  if (ctx.life.clock.now() - first.at < unknownWindowMs(ctx)) return;
  const failing = read.surfaces.find((r) => r.shown !== "yes");
  const surface = failing?.name ?? (env === undefined ? "no environment" : env.name);
  const error = read.readError ?? failing?.why ?? "the read gave no reason";
  const opened = openFindingBlocker(ctx.store, project, {
    card,
    cause: "unknown-deploy-check",
    check: { kind: "deploy-shown", repo, commit },
    detail: `pmv ${card} ${commit.slice(0, 12)}: the deploy check has answered "unknown" for ${Math.round((ctx.life.clock.now() - first.at) / 60_000)} minutes, so no verifier started. Commit ${commit}; surface ${surface}; read error: ${error}. devd keeps reading; the card waits and no gate is skipped.`,
  });
  if (opened) ctx.store.appendEvent("verify.unknown-told", { card, commit, surface, error });
}

/** Why the verifier waits: the config gap, a deploy read that answered unknown, or a tag without the commit. */
function waitReason(
  configGap: boolean,
  read: EnvironmentRead,
): "config" | "unknown" | "not-in-tag" {
  if (configGap) return "config";
  return read.shown === "unknown" ? "unknown" : "not-in-tag";
}

/** Records the wait of a landing whose environment does not show it; returns the surface note. */
async function recordWait(
  ctx: TickCtx,
  at: { project: string; card: string; commit: string; repo: string },
  env: PmvEnvironment | undefined,
  read: EnvironmentRead,
): Promise<string> {
  const { project, card, commit, repo } = at;
  const { surfaces, readError } = read;
  const failing = surfaces.find((r) => r.shown !== "yes");
  const main = env === undefined || failing === undefined || failing.name === env.name;
  const gap = readError === null && main ? configGap(env, repo) : null;
  const where =
    failing === undefined ? "" : ` (surface ${failing.name}, ${failing.url ?? "no version url"})`;
  let waits = ctx.store
    .landedEventsOfKind(card, "verify.waits")
    .find((e) => e.data.commit === commit);
  if (waits === undefined) {
    ctx.store.appendEvent("verify.waits", {
      card,
      commit,
      surface: failing?.name ?? null,
      reason: waitReason(gap !== null, read),
      why: gap?.cause ?? `the verifier waits for the staging deploy of ${commit}${where}`,
    });
    waits = ctx.store
      .landedEventsOfKind(card, "verify.waits")
      .find((e) => e.data.commit === commit);
  }
  if (gap !== null) await tellConfigGap(ctx, project, card, commit, gap.cause, repo);
  // An installed devd waits for a release tag, and releases are hours apart: no message for it.
  const long =
    (env === undefined || !isInstalledEnvironment(env)) &&
    ctx.life.clock.now() - (waits?.at ?? ctx.life.clock.now()) >= WAIT_LONG_MS;
  if (long) {
    await tellWaitLong(ctx, project, card, commit, waitState(read, gap?.cause ?? null), repo);
  }
  return where;
}

/**
 * Fetches origin into the card's repo, so the landing is read from a checkout that does not lag
 * it. False, with the error and the hint recorded, when the fetch failed: no verifier starts.
 */
async function fetchedOrigin(
  ctx: TickCtx,
  project: string,
  card: string,
  repo: string,
): Promise<boolean> {
  try {
    // One fetch per repo and pass, shared by every card; a failed fetch is shared too.
    await fetchedOnce(ctx, repo, async () => ctx.seams.fetchOrigin?.(repo));
    return true;
  } catch (e) {
    if (e instanceof TickCallError && e.deferral) throw new TickDeferred(messageOf(e));
    recordErrorOnce(
      ctx,
      project,
      card,
      "spawn",
      `no verifier yet: ${messageOf(e)}; run git fetch in the repo`,
    );
    return false;
  }
}

/** The landed environment of the card's repo when it shows `commit`; null when it does not. */
async function environmentHolds(
  ctx: TickCtx,
  project: string,
  card: string,
  commit: string,
  repo: string,
  postDeploy: boolean,
): Promise<string | null> {
  const environment = repoEnvironment(repo);
  if (!environment.ok) {
    recordError(ctx, project, card, "card", environment.error);
    return null;
  }
  const env = environment.value;
  if (!(await fetchedOrigin(ctx, project, card, repo))) return null;
  // Only a post-deploy criterion needs staging to run the landed commit.
  if (!postDeploy && (env === undefined || !isInstalledEnvironment(env)))
    return describeEnvironment(env, ctx.version);
  const read = await readEnvironment(ctx, env, repo, commit);
  if (read.shown === "yes")
    return describeEnvironment(env, read.version, read.surfaces, commit, project);
  // The fetch above worked, so the local repo holds what origin holds. A commit that no release
  // can hold is told once; the walk does not read for it again.
  if (await noteUndeployable(ctx, project, card, commit, repo)) return null;
  const where = await recordWait(ctx, { project, card, commit, repo }, env, read);
  if (read.shown === "unknown" && env !== undefined && isInstalledEnvironment(env))
    await tellUnknownRead(ctx, { project, card, commit, repo }, env, read);
  const why = `no verifier yet: the environment does not show ${commit} (${read.shown})${where}${read.readError === null ? "" : `: ${read.readError}`}`;
  if (await releaseIsComing(ctx, project, card, commit, read.shown)) {
    // A normal wait for the release: a note per pass, no error and no failure observation.
    recordError(ctx, project, card, "spawn", new TickCallError(why, true));
    return null;
  }
  recordErrorOnce(ctx, project, card, "spawn", why);
  return null;
}

/**
 * True while the release of the landed commit is due or running and the wait is younger than
 * `WAIT_LONG_MS`: the wait is expected, so it is no error of the card. A read that fails says no.
 * A project with no deploy command counts as coming when the read says "no".
 */
async function releaseIsComing(
  ctx: TickCtx,
  project: string,
  card: string,
  commit: string,
  shown: EnvironmentRead["shown"],
): Promise<boolean> {
  const first = ctx.store
    .landedEventsOfKind(card, "verify.waits")
    .find((e) => e.data.commit === commit);
  if (first !== undefined && ctx.life.clock.now() - first.at >= WAIT_LONG_MS) return false;
  // A project with no deploy command has its deploy outside devd: a read that says "no" is the
  // normal wait for it. A read that failed or says "unknown" stays an error.
  if (deployOf(ctx.config, project) === null) return shown === "no";
  // One answer per project and pass, shared by every card of the walk.
  return dueOnce(ctx, project, () => releaseDue(ctx, project));
}

/** True while the release of the head of the project's deploy branch is due or running. A read that fails says no. */
async function releaseDue(ctx: TickCtx, project: string): Promise<boolean> {
  const deploy = deployOf(ctx.config, project);
  if (deploy === null) return false;
  try {
    const group = deployGroup(ctx.config, project);
    if (group.some((p) => lastRun(ctx, p)?.exit === null)) return true;
    const head = (await ctx.seams.head?.(deploy.repo, deploy.branch)) ?? null;
    if (head === null) return false;
    // With no count rule, the head is due until it has a launch.
    if (deploy.afterCommits === undefined)
      return !group.some((p) =>
        ctx.store.eventExists("deploy.launch", { project: p, commit: head.commit }),
      );
    const due = await dueDecision(
      ctx,
      project,
      { repo: deploy.repo, afterCommits: deploy.afterCommits, group },
      head.commit,
    );
    return due.due;
  } catch {
    return false;
  }
}

/**
 * True when the landing's commit is on no deployable branch: it is no ancestor of the deploy
 * branch of the project, so no release can hold it. The first time, one `verify.undeployable`
 * and one blocker are written. A read that fails is no answer: false, and nothing is written.
 */
async function noteUndeployable(
  ctx: TickCtx,
  project: string,
  card: string,
  commit: string,
  repo: string,
): Promise<boolean> {
  const deploy = deployOf(ctx.config, project);
  if (deploy === null || deploy.repo !== repo || ctx.seams.descends === undefined) return false;
  // A noted landing keeps its one event and blocker; `reopenHeld` clears a verdict that stopped being true.
  if (undeployableNoted(ctx, card, commit)) return true;
  let deployed: string;
  try {
    const cached = (await ctx.seams.head?.(deploy.repo, deploy.branch)) ?? null;
    if (cached === null) return false;
    if ((await ctx.seams.descends(repo, commit, cached.commit)) !== false) return false;
    // The pass read that head before this landing may have merged: a verdict is made from a
    // read taken after the landing was read, so the head is read again.
    const head = (await ctx.seams.head?.(deploy.repo, deploy.branch, true)) ?? null;
    if (head === null) return false;
    deployed = head.commit;
    if ((await ctx.seams.descends(repo, commit, deployed)) !== false) return false;
  } catch {
    return false;
  }
  ctx.store.appendEvent("verify.undeployable", {
    card,
    commit,
    project,
    repo,
    branch: deploy.branch,
    deployed,
  });
  openFindingBlocker(ctx.store, project, {
    card,
    cause: "landed commit is on no deployable branch",
    check: { kind: "verifier-moved" },
    detail: `pmv ${card} ${commit.slice(0, 12)}: the landed environment does not show this commit, and it is not an ancestor of ${deploy.branch}, so no release can hold it. devd checks it again when the commit reaches ${deploy.branch}, after a new landing commit, or after devd pmv reopen --card ${card} --reason "<what changed>".`,
  });
  return true;
}

/**
 * A landing noted as undeployable whose commit the deploy branch head now holds: the verdict is
 * no longer true, so `verify.reopened` is written by devd. The `verifier-moved` check of the
 * blocker then closes it. A false or null answer, or a read that fails, writes nothing.
 */
async function reopenHeld(ctx: TickCtx, project: string, landings: readonly MergedLanding[]) {
  const deploy = deployOf(ctx.config, project);
  if (deploy === null || ctx.seams.descends === undefined) return;
  for (const l of landings) {
    if (!undeployableNoted(ctx, l.card_id, l.commit_sha)) continue;
    try {
      const head = (await ctx.seams.head?.(deploy.repo, deploy.branch)) ?? null;
      if (head === null) return;
      if ((await ctx.seams.descends(deploy.repo, l.commit_sha, head.commit)) !== true) continue;
      ctx.store.reopenVerification(
        l.card_id,
        `commit ${l.commit_sha.slice(0, 12)} is now an ancestor of ${deploy.branch}`,
        "devd",
      );
    } catch {
      // A read that fails is no answer: the verdict stays.
    }
  }
}

/**
 * An old verdict: it is not PASS and holds by no waiver, no verifier of the card runs or waits,
 * the current card text passed its text review, and a criterion that the verdict did not pass has
 * another hash now than at the start of the verifier that reported it (or is gone). A FAIL
 * criterion with the same hash keeps the verdict: that check still says the code is wrong. A
 * verdict whose verifier stored no hashes stays. devd then writes `verify.reopened` with the
 * cause `criteria-text`, and the steps of the pass start one verifier.
 */
function reopenForCriteriaText(ctx: TickCtx, project: string, card: string, commit: string): void {
  try {
    const { store } = ctx;
    if (store.newestLanding(card)?.commit !== commit) return;
    const verdict = currentVerificationVerdict(store, card, commit, undefined);
    if (verdict === null || verdict.verdict === "PASS") return;
    if (verifierHeld(ctx, card) || checkHolds(store, card, commit)) return;
    if (!store.specPassed(card)) return;
    const reported = store
      .cardEventsOfKind(card, "pmv.verdict")
      .findLast((e) => e.data.commit === commit);
    const session = reported?.data.session;
    if (typeof session !== "string") return;
    const judged = z
      .record(z.string(), z.string())
      .safeParse(
        store.eventWhere("verify.started", { card, session }, "newest")?.data.criteria_hashes,
      );
    if (!judged.success) return;
    const now = criteriaHashes(store, card);
    const parsed = z
      .array(z.looseObject({ n: z.number(), verdict: z.string() }))
      .safeParse(JSON.parse(verdict.criteria));
    if (now === undefined || !parsed.success) return;
    const waived = waivedReasons(store, card, commit);
    const open = parsed.data.filter((c) => c.verdict !== "PASS" && !waived.has(c.n));
    const before = (n: number): string | undefined => judged.data[String(n)];
    const moved = (n: number): boolean => before(n) !== undefined && now[String(n)] !== before(n);
    if (!open.some((c) => moved(c.n))) return;
    if (open.some((c) => c.verdict === "FAIL" && before(c.n) !== undefined && !moved(c.n))) return;
    store.reopenVerification(
      card,
      `a corrected criterion passed its text review`,
      "tick",
      CRITERIA_TEXT_CAUSE,
    );
  } catch (e) {
    recordError(ctx, project, card, "card", e);
  }
}

/** True when `verify.undeployable` was written for the landing's commit and no `verify.reopened` came after it. */
function undeployableNoted(ctx: TickCtx, card: string, commit: string): boolean {
  let noted = false;
  const events = ctx.store.landedEventsOfKind(card, "verify.undeployable", "verify.reopened");
  for (const e of [...events].sort((a, b) => a.id - b.id)) {
    if (e.kind === "verify.reopened") noted = false;
    else if (e.data.commit === commit) noted = true;
  }
  return noted;
}

/**
 * The rerun of a verifier blocker's check, code only: the repo config now says what the
 * environment runs, or the landed environment now shows the commit.
 */
export async function verifierCheckPasses(
  ctx: TickCtx,
  check:
    | { readonly kind: "config-gap"; readonly repo: string }
    | {
        readonly kind: "deploy-shown";
        readonly repo: string;
        readonly commit: string;
      },
): Promise<boolean> {
  const environment = repoEnvironment(check.repo);
  if (!environment.ok) return false;
  if (check.kind === "config-gap") return configGap(environment.value, check.repo) === null;
  const read = await readEnvironment(ctx, environment.value, check.repo, check.commit);
  return read.shown === "yes";
}

/** What the environment of `repo` shows of `commit`: yes, no, or unknown with the reason the read failed. */
export async function deployShown(
  ctx: TickCtx,
  repo: string,
  commit: string,
): Promise<{ readonly shown: Shown; readonly why: string | null }> {
  const environment = repoEnvironment(repo);
  if (!environment.ok) return { shown: "unknown", why: `no environment for ${repo}` };
  const read = await readEnvironment(ctx, environment.value, repo, commit);
  return { shown: read.shown, why: read.readError };
}

/** Stops the card's running Engineer. False when the stop failed. */
async function stopEngineer(ctx: TickCtx, project: string, card: string): Promise<boolean> {
  const engineer = ctx.store
    .runningSessions()
    .find((r) => r.role === "engineer" && r.card_id === card && r.verifier !== true);
  if (engineer === undefined) return true;
  const stopped = await stopSessionLocked(engineer.session_id, ctx.life, "stop", "tick", "tick", {
    name: "release-stop",
    why: `the landing of ${card} is released to its verifier`,
  });
  if (!stopped.ok) recordError(ctx, project, card, "stop", `stop failed: ${stopped.error.kind}`);
  else
    recordAct(ctx, project, {
      key: `release-stop:${engineer.session_id}`,
      card,
      session: engineer.session_id,
      action: "stop",
    });
  return stopped.ok;
}

/**
 * The release step stops the builder of a landing and starts the verifier. It leaves a running
 * verifier alone and writes one `skip` act for it.
 */
function keepVerifier(ctx: TickCtx, project: string, row: SessionRow): void {
  const key = `release-kept:${row.session_id}`;
  ctx.logger?.log({
    kind: "tick_keep",
    rule: "release",
    session: row.session_id,
    card: row.card_id ?? "",
  });
  if (ctx.store.hasTickAct(key)) return;
  recordAct(ctx, project, {
    key,
    card: row.card_id ?? "",
    session: row.session_id,
    action: "skip",
  });
}

/**
 * The live team lead that admits the verifier: the card's project first, then any other project of
 * the same connection that names the same repo, so a gone lead of one does not leave the card bare.
 */
async function servingTl(
  ctx: TickCtx,
  project: string,
  connection: string | undefined,
  repo: string,
): Promise<{ attempt: AutomaticAttempt; project: string } | null> {
  const same = Object.entries(ctx.config.projects ?? {})
    .filter(
      ([name, p]) =>
        name !== project &&
        p.connection === connection &&
        (p.repo === repo || Object.values(p.repos ?? {}).some((r) => r.path === repo)),
    )
    .map(([name]) => name);
  for (const name of [project, ...same]) {
    const attempt = await liveTl(ctx, name);
    if (attempt !== null) return { attempt, project: name };
  }
  return null;
}

/** What the verifier spawn needs. Null, with the reason recorded once, when it cannot start yet. */
async function spawnPlan(
  ctx: TickCtx,
  project: string,
  card: string,
  commit: string,
  repo: string,
  landing: NewestLanding | null,
  placement: "fleet" | "local",
  onHq = false,
) {
  const none = (why: string) => {
    recordErrorOnce(ctx, project, card, "spawn", `no verifier: ${why}`);
    return null;
  };
  const open = connectionOf(ctx, project);
  if (open === null) return none("the card has no open connection");
  const row = ctx.store.newestEngineerSession(card, true);
  if (row === null) return none("the card has no Engineer session");
  const postDeploy = hasPostDeploy(cardRecords(ctx.store, card));
  const environment = await environmentHolds(ctx, project, card, commit, repo, postDeploy);
  if (environment === null) return null;
  // A standalone install has no lead: the verifier is admitted with a null attempt.
  const served = !startNeedsLead(ctx.config, project, true)
    ? { project, attempt: null }
    : placement === "fleet"
      ? await servingTl(ctx, project, ctx.config.projects?.[project]?.connection, repo)
      : { project, attempt: undefined };
  if (served === null) return none(`no live team lead for ${project}`);
  if (placement === "local" && !onHq && (row.project !== project || row.machine !== "hq"))
    return none("the Engineer does not belong to this local project");
  const base = await automaticSpawnArgs(ctx, project, card, open, { repo, landing }, placement);
  if (base === null) return none("the spawn arguments are unresolved");
  return { environment, attempt: served.attempt, tlProject: served.project, base };
}

function isCurrentLanding(
  store: Store,
  card: string,
  landing: NewestLanding | null,
  commit: string,
): boolean {
  const current = store.newestLanding(card);
  return (
    current?.seq === landing?.seq &&
    current?.commit === landing?.commit &&
    (landing === null || landing.commit === commit)
  );
}

/** Leave the paused landing pending and retry its card comment until it succeeds. */
async function idlePaused(ctx: TickCtx, project: string, card: string): Promise<void> {
  const pause = idleVerificationPause(ctx.store, card);
  if (pause === null) return;
  const key = `verify-idle-comment:${pause.id}`;
  if (ctx.store.eventsWithKey("tick.act", key).length > 0) return;
  const open = connectionOf(ctx, project);
  if (open === null) return;
  const sent = await commentCard(open, cardRef(card), String(pause.data.reason));
  if (!sent.ok) recordError(ctx, project, card, "card", describeCardError(sent.error));
  else recordAct(ctx, project, { key, card, session: null, action: "skip" });
}

/** A failed verifier spawn: a held spawn lock or an ended admission deadline only waits for the next pass. */
/** One unmet credential need for a verifier secret that cannot be read; a repeat adds none. */
function openSecretNeed(ctx: TickCtx, project: string, card: string, name: string): void {
  const resource = `verifier-secret-${name.toLowerCase().replaceAll("_", "-")}`;
  const open = unmetOwnerNeeds(ctx.store).some(
    (n) => n.project === project && n.kind === "credential" && n.resource === resource,
  );
  if (open) return;
  addOwnerNeed(ctx.store, {
    card,
    what: `${card}: the verifier cannot start because the secret for ${name} cannot be read from Secret Manager. Check the secret and the machine's access to it.`,
    env: null,
    machine: HQ_MACHINE,
    project,
    by: "devd",
    kind: "credential",
    resource,
  });
}

/**
 * True when the newest spawn note of the card that names a wait holds this text and no verifier
 * started after it: the wait has not changed, so it needs no new note.
 */
function sameWaitNoted(ctx: TickCtx, card: string, why: string): boolean {
  try {
    const last = ctx.store
      .cardEventsOfKind(card, "tick.deferral", "verify.started")
      .findLast(
        (e) =>
          e.kind === "verify.started" ||
          (e.data.stage === "spawn" && WAITS.test(String(e.data.error ?? ""))),
      );
    return last?.kind === "tick.deferral" && last.data.error === why;
  } catch {
    // An unreadable history falls back to the note.
    return false;
  }
}

async function spawnRefused(
  ctx: TickCtx,
  project: string,
  card: string,
  res: { readonly exitCode: number; readonly stderr: string },
  landing: string | number,
  argv: readonly string[],
): Promise<void> {
  const why = res.stderr.split("\n")[0]?.trim() || `spawn exited ${res.exitCode}`;
  if (why.startsWith(DEVD_UPDATED_REFUSAL)) {
    // devd was installed during this pass: the next pass runs the new devd and starts the verifier.
    recordError(ctx, project, card, "spawn", new TickCallError(why, true));
    return;
  }
  // A held provider is a wait: no error, no message; the next pass after the hold starts it.
  if (isHeldRefusal(why)) return;
  if (WAITS.test(why)) {
    if (!sameWaitNoted(ctx, card, why))
      recordError(ctx, project, card, "spawn", new TickCallError(why, true));
    return;
  }
  if (why.includes(ADMISSION_DEFERRED)) {
    recordError(ctx, project, card, "spawn", new TickCallError(why, true));
    return;
  }
  recordErrorOnce(ctx, project, card, "spawn", `landing ${landing}: ${why}`);
  const secret = unreadableSecretName(why);
  if (secret !== null) openSecretNeed(ctx, project, card, secret);
  if (!why.startsWith(NO_FIT_REFUSED)) return;
  // A card that no machine fits opens a placement episode and tells the TL once.
  recordCheck(ctx.store, card, why, ctx.life.clock.now(), placementSeen(ctx, card));
  await waitForFit(ctx, project, card, why, argv);
}

/** The HQ verifier slots in use and the limit. */
export function hqVerifierSlots(ctx: TickCtx): { busy: number; limit: number } {
  const limit = ctx.config.hq_verifier_slots ?? DEFAULT_HQ_VERIFIER_SLOTS;
  const busy =
    ctx.store
      .runningSessions()
      .filter((r) => r.verifier === true && r.machine === "hq" && r.status !== "gone").length +
    runningPreflights(ctx);
  return { busy, limit };
}

/** True, with a deferral note, when HQ already runs as many verifiers as `hq_verifier_slots` allows. */
function hqVerifierWaits(ctx: TickCtx, project: string, card: string): boolean {
  const { busy, limit } = hqVerifierSlots(ctx);
  if (busy < limit) return false;
  const why = `${busy} of ${limit} HQ verifier slots are in use`;
  recordError(ctx, project, card, "spawn", new TickCallError(why, true));
  return true;
}

/**
 * Where the verifier runs: a card whose proof must come from HQ gets it there, as a local one
 * does, and waits (null, with a deferral note) while HQ holds its limit of verifiers.
 */
function verifierPlacement(
  ctx: TickCtx,
  project: string,
  card: string,
  placement: "fleet" | "local",
): { placement: "fleet" | "local"; onHq: boolean } | null {
  const onHq = cardHostsOnHq(cardRecords(ctx.store, card), ctx.config.machines ?? {});
  const resolved = onHq || standaloneInstall(ctx.config) ? "local" : placement;
  if (resolved !== "local") return { placement, onHq };
  return hqVerifierWaits(ctx, project, card) ? null : { placement: resolved, onHq };
}

/**
 * True while an open named-host `no-fit` episode of the card has the placement inputs of now:
 * the spawn is not tried, and a report that failed to send goes out again.
 */
async function namedHostHeld(
  ctx: TickCtx,
  project: string,
  card: string,
  argv: readonly string[],
): Promise<boolean> {
  const episode = openEpisode(ctx.store, card);
  if (episode === null || !NAMED_HOST_FAULT.test(episode.cause)) return false;
  if (episode.seen !== placementSeen(ctx, card)) return false;
  await waitForFit(ctx, project, card, episode.cause, argv);
  return true;
}

/** False when a held named-host fault or a failed Engineer stop means the spawn is not tried now. */
async function readyToSpawn(
  ctx: TickCtx,
  project: string,
  card: string,
  argv: readonly string[],
): Promise<boolean> {
  if (await namedHostHeld(ctx, project, card, argv)) return false;
  return stopEngineer(ctx, project, card);
}

/**
 * The step for a run that ended by itself: "resumed" when its session was resumed with the facts of
 * its end; otherwise the facts, to put in front of the first message of a new session, or null
 * when the last run was ended by a stop or a report and today's start applies.
 */
async function continuation(
  ctx: TickCtx,
  project: string,
  card: string,
  commit: string,
  resume: ResumeEngineer | undefined,
): Promise<string | "resumed" | null> {
  const run = endedByItselfRun(ctx, card);
  if (run === null) return null;
  const text = continuationText(card, commit, run.last.seconds);
  if (resume !== undefined && (await continueVerifier(ctx, project, card, run.last, text, resume)))
    return "resumed";
  return text;
}

/**
 * The newest run of the card's newest verifier session (even one before a reopen) when it ended by
 * itself, with the facts of its end. An end older than the current run (the run reported, or was
 * resumed since) is not this run's.
 */
function endedByItselfRun(ctx: TickCtx, card: string): { last: Ended; session: SessionRow } | null {
  const named = ctx.store.landedEventsOfKind(card, "verify.started").at(-1)?.data.session;
  const newest = typeof named === "string" ? ctx.store.getSession(named) : null;
  const row = ctx.store
    .landedEventsOfKind(card, "verify.ended")
    .findLast((e) => e.data.card === card && e.data.session === newest?.session_id);
  const last = row === undefined ? null : endedOf(row);
  if (newest === null || last === null || last.runStart !== runStart(newest)) return null;
  return endedByItself(last) ? { last, session: newest } : null;
}

/** True when a start of the card would resume its ended session: that run ended by itself. */
const resumable = (ctx: TickCtx, card: string): boolean =>
  endedByItselfRun(ctx, card)?.session.status === "gone";

/** One deferral note per landing while the card's Engineer builds a follow-up. */
function deferForFollowUp(ctx: TickCtx, project: string, card: string): void {
  const error = `no verifier yet: the Engineer of ${card} was resumed after the landing; the verifier waits for its next landing or its end`;
  const noted = ctx.store
    .landedEventsOfKind(card, "tick.deferral")
    .some((e) => e.data.error === error);
  if (!noted) recordError(ctx, project, card, "spawn", new TickCallError(error, true));
}

/** Why a card gets no verifier start now, whatever the release it landed in. */
type Bar = "idle-pause" | "stuck" | "not-current" | "follow-up";

/**
 * The tests that every start of a verifier makes first, in this order: an idle pause, the runs of
 * this landing that ended with no verdict (`MAX_STARTS`), a landing that is not the newest and an
 * Engineer that builds a follow-up. `startVerifier` answers the bar; `candidateOf` leaves the card
 * out of its release plan. `runs` are the ended runs, read after `recordEnded`.
 */
function startBar(
  ctx: TickCtx,
  card: string,
  commit: string,
  landing: NewestLanding | null,
): { bar: Bar | null; runs: Ended[] } {
  if (idleVerificationPause(ctx.store, card) !== null) return { bar: "idle-pause", runs: [] };
  recordEnded(ctx, card, commit);
  // A run is one session plus one run start: a resume leaves `verify.started` at one row.
  const runs = endedRuns(ctx.store, card);
  if (runs.length >= MAX_STARTS) return { bar: "stuck", runs };
  if (!isCurrentLanding(ctx.store, card, landing, commit)) return { bar: "not-current", runs };
  if (buildsFollowUp(ctx.store, card)) return { bar: "follow-up", runs };
  return { bar: null, runs };
}

/** The cause of the blocker for a card that no running machine fits. */
function capabilityCause(
  need: CardNeeds,
  gaps: readonly { readonly missing: readonly string[]; readonly unknown: readonly string[] }[],
): string {
  const everyUnknown =
    gaps.length > 0 &&
    gaps.every((g) => g.unknown.length > 0 && g.missing.every((m) => m.startsWith("host:")));
  if (everyUnknown) return "capability check could not run";
  const hosts = need.hosts.map((h) => `host ${h}`);
  return `missing capability ${[...need.names, ...hosts].join(", ")}`;
}

/** True when HQ has a free verifier slot. */
function hqHasSlot(ctx: TickCtx): boolean {
  const { busy, limit } = hqVerifierSlots(ctx);
  return busy < limit;
}

/** True when the worker has a free slot: its configured slots less its running sessions, cut to its box count when this pass read one. */
function workerHasSlot(ctx: TickCtx, machine: string): boolean {
  // A worker that is not `ok` in the health state has no free slot.
  if (healthOf(ctx.store, machine).state !== "ok") return false;
  const slots = ctx.config.machines?.[machine]?.slots ?? 0;
  const own = slots - ctx.store.runningSessions().filter((r) => r.machine === machine).length;
  const box = ctx.boxCounts?.get(machine);
  return (box ? Math.min(own, box.cap - box.n) : own) > 0;
}

/**
 * Picks the machine for a verifier whose criteria name capabilities: the first running machine
 * that has all of them and a free verifier slot. Null when none starts it now: the card waits
 * for a slot, or one blocker says that no machine fits.
 */
function chooseMachine(
  ctx: TickCtx,
  project: string,
  card: string,
  repo: string,
  need: CardNeeds,
): string | null {
  const machines = runningMachines(ctx);
  const fit = machines.filter((m) => machineFits(ctx.store, m, project, need));
  if (fit.length === 0) {
    const gaps = lacks(ctx.store, machines, project, need);
    const detail = gaps
      .map(
        (g) =>
          `${g.machine} lacks ${[...g.missing, ...g.unknown.map((u) => `${u} (the check gave no answer)`)].join(", ") || "nothing"}`,
      )
      .join("; ");
    openFindingBlocker(ctx.store, project, {
      card,
      cause: capabilityCause(need, gaps),
      check: { kind: "capability-fit", card, project, repo },
      detail: `pmv ${card}: no verifier starts, because no running machine has what the criteria need (${[...need.names, ...need.hosts.map((h) => `host ${h}`)].join(", ")}). ${detail}.`,
    });
    return null;
  }
  for (const m of fit) if (m === "hq" ? hqHasSlot(ctx) : workerHasSlot(ctx, m)) return m;
  if (fit.includes("hq")) hqVerifierWaits(ctx, project, card);
  return null;
}

/** The repository key of `repo` in the project's named repositories; none for a single-repository project. */
function repoKeysFor(ctx: TickCtx, project: string, repo: string): string[] {
  const key = repositoryKeyForPath(ctx.config, project, repo);
  return key === undefined ? [] : [key];
}

/** The rerun of a capability blocker's check: some running machine now fits the card. */
export function capabilityFitPasses(
  ctx: TickCtx,
  check: { readonly card: string; readonly project: string; readonly repo: string },
): boolean {
  const need = cardNeeds(ctx, check.card, check.repo);
  return (
    need.names.length === 0 ||
    runningMachines(ctx).some((m) => machineFits(ctx.store, m, check.project, need))
  );
}

/** The placement of a verifier pinned to `machine`. */
function pinnedPlacement(machine: string): { placement: "fleet" | "local"; onHq: boolean } {
  return machine === "hq"
    ? { placement: "local", onHq: true }
    : { placement: "fleet", onHq: false };
}

type Site = {
  readonly chosen: string | undefined;
  readonly where: { placement: "fleet" | "local"; onHq: boolean };
};

/** Where the verifier starts, or null when it waits: a machine that fits, the free-slot rule, the resource gate. */
function chooseSite(
  ctx: TickCtx,
  project: string,
  card: string,
  repo: string,
  placement: "fleet" | "local",
): Site | null {
  const needs = cardNeeds(ctx, card, repo);
  const chosen =
    needs.names.length === 0 ? undefined : chooseMachine(ctx, project, card, repo, needs);
  if (chosen === null) return null;
  const where =
    chosen === undefined
      ? verifierPlacement(ctx, project, card, placement)
      : pinnedPlacement(chosen);
  if (where === null) return null;
  const fleet = startMachines(ctx, project, card, repoKeysFor(ctx, project, repo)).filter(
    (m) => m !== "hq",
  );
  const startOn = chosen !== undefined ? [chosen] : where.placement === "local" ? ["hq"] : fleet;
  const machines = startOn.length === 0 ? ["hq"] : startOn;
  if (!gateJob(ctx, { kind: "verifier", card, machines })) return null;
  return { chosen, where };
}

/** The handler of each bar: the idle comment, the one blocker, the follow-up note or nothing. */
async function answerBar(
  ctx: TickCtx,
  project: string,
  card: string,
  commit: string,
  bar: Bar,
  runs: readonly Ended[],
): Promise<void> {
  if (bar === "idle-pause") return idlePaused(ctx, project, card);
  if (bar === "stuck") return tellStuck(ctx, project, card, commit, runs);
  if (bar === "follow-up") deferForFollowUp(ctx, project, card);
}

/** Starts the verifier of a landing, once the environment shows its commit. */
export async function startVerifier(
  ctx: TickCtx,
  project: string,
  card: string,
  commit: string,
  repo: string,
  landing: NewestLanding | null,
  wanted: readonly number[],
  placement: "fleet" | "local" = "fleet",
  resume?: ResumeEngineer,
  release?: ReleasePlan,
): Promise<void> {
  if (verifierHeld(ctx, card)) return;
  const { bar, runs } = startBar(ctx, card, commit, landing);
  if (bar !== null) return answerBar(ctx, project, card, commit, bar, runs);
  const carried = await continuation(ctx, project, card, commit, resume);
  if (carried === "resumed") return;
  const site = chooseSite(ctx, project, card, repo, placement);
  if (site === null) return;
  const { chosen, where } = site;
  const plan = await spawnPlan(
    ctx,
    project,
    card,
    commit,
    repo,
    landing,
    where.placement,
    where.onHq,
  );
  if (plan === null) return;
  if (!isCurrentLanding(ctx.store, card, landing, commit)) return;
  const { environment, attempt, tlProject, base } = plan;
  const seq = landing?.seq;
  const round = failedRounds(ctx.store, card) + 1;
  const argv = [
    ...pinnedArgs(base, chosen),
    "--verifier",
    ...(seq === undefined ? [] : ["--landing", String(seq), "--expect-landing-commit", commit]),
    "--prompt",
    startMessageOf(carried, { card, commit, wanted, round, environment }, release),
  ];
  // The Engineer stops and the verifier starts in one step, so the card keeps its slot.
  if (!(await readyToSpawn(ctx, project, card, argv))) return;
  const spawn = () => ctx.seams.spawn(argv, repo);
  const res = await ctx.unlocked(() =>
    attempt === undefined
      ? spawn()
      : inAutomaticFill(
          {
            project,
            verifier: true,
            ...(tlProject === project ? {} : { alternateLead: { project: tlProject, repo } }),
            attempt,
            remainingMs: () => ctx.calls?.remainingMs() ?? 5_000,
          },
          spawn,
        ),
  );
  if (res.exitCode !== 0) return spawnRefused(ctx, project, card, res, seq ?? commit, argv);
  clearCause(ctx.store, card);
  // The report of a verifier is accepted only against its own start: session, landing and commit.
  const live = verifierOf(ctx.store, card);
  if (live === undefined)
    return recordError(ctx, project, card, "spawn", "the verifier has no session row");
  recordVerifyStarted(ctx.store, card, live.session_id, { commit, seq: seq ?? 0 });
  if (release !== undefined) recordReleaseStart(ctx, live.session_id, release);
  recordAct(ctx, project, {
    key: `verify:${card}:${commit}:${runs.length}`,
    card,
    session: null,
    action: "spawn",
  });
}

/**
 * Starts the rehearsal session of an open request: the spawn path, placement, verifier slots, role
 * permissions and secrets of a verifier start after the landing, with `--rehearse` in place of a
 * landing. True when the session started; false, with the reason recorded once, when it waits.
 */
export async function startRehearsalSession(
  ctx: TickCtx,
  project: string,
  card: string,
  repo: string,
  request: OpenRequest,
): Promise<boolean> {
  const none = (why: string) => {
    recordErrorOnce(ctx, project, card, "spawn", `no rehearsal: ${why}`);
    return false;
  };
  const open = connectionOf(ctx, project);
  if (open === null) return none("the card has no open connection");
  if (ctx.store.newestEngineerSession(card, true) === null)
    return none("the card has no Engineer session");
  const placement = "fleet";
  const site = chooseSite(ctx, project, card, repo, placement);
  if (site === null) return false;
  const { chosen, where } = site;
  const served = !startNeedsLead(ctx.config, project, true)
    ? { project, attempt: null }
    : where.placement === "fleet"
      ? await servingTl(ctx, project, ctx.config.projects?.[project]?.connection, repo)
      : { project, attempt: undefined };
  if (served === null) return none(`no live team lead for ${project}`);
  const base = await automaticSpawnArgs(
    ctx,
    project,
    card,
    open,
    { repo, landing: null },
    where.placement,
  );
  if (base === null) return none("the spawn arguments are unresolved");
  const argv = [
    ...pinnedArgs(base, chosen),
    "--verifier",
    "--rehearse",
    "--prompt",
    `This is rehearsal request ${request.id} of ${request.checks.length} live check(s).`,
  ];
  const { attempt, project: tlProject } = served;
  const spawn = () => ctx.seams.spawn(argv, repo);
  const res = await ctx.unlocked(() =>
    attempt === undefined
      ? spawn()
      : inAutomaticFill(
          {
            project,
            verifier: true,
            ...(tlProject === project ? {} : { alternateLead: { project: tlProject, repo } }),
            attempt,
            remainingMs: () => ctx.calls?.remainingMs() ?? 5_000,
          },
          spawn,
        ),
  );
  if (res.exitCode !== 0) {
    await spawnRefused(ctx, project, card, res, `rehearsal ${request.id}`, argv);
    return false;
  }
  clearCause(ctx.store, card);
  recordAct(ctx, project, {
    key: `rehearse:${card}:${request.id}`,
    card,
    session: null,
    action: "spawn",
  });
  return true;
}

/**
 * Writes the start record of a release session: one `verify.batch` that names the release and its
 * cards, and for each card after the first one `verify.started` with the release id, so that the
 * session may report for it. The first card's start is written by the spawn.
 */
function recordReleaseStart(ctx: TickCtx, session: string, plan: ReleasePlan): void {
  const { store } = ctx;
  store.appendEvent("verify.batch", {
    session,
    release: plan.release,
    repo: plan.repo,
    cards: plan.cards.map(({ card, commit, seq }) => ({ card, commit, seq })),
  });
  for (const { card, commit, seq } of plan.cards.slice(1)) {
    store.appendEvent("verify.started", {
      card,
      commit,
      round: failedRounds(store, card) + 1,
      seq,
      session,
      release: plan.release,
      ...definedHashes(store, card),
    });
    store.claimLandedCard(card, commit, session);
  }
}

/**
 * A card with no verifier criterion gets its PASS only when the landed environment shows the
 * commit: "Done" means the commit runs there, so the card is read as a post-deploy card. A repo with
 * no environment can show no deploy, so nothing is waited for. A config that does not parse is
 * recorded by `environmentHolds`, and no verdict is stored. A repo with no environment whose merge
 * `devd ship` read the checks of (`mergeOnlyHolds`) gets no verdict either: the finish accepts the
 * merge as it is. Any other such card keeps the automatic PASS.
 */
async function passWhenDeployed(
  ctx: TickCtx,
  project: string,
  card: string,
  commit: string,
  repo: string,
): Promise<void> {
  const environment = repoEnvironment(repo);
  const none = environment.ok && environment.value === undefined;
  if (!none && (await environmentHolds(ctx, project, card, commit, repo, true)) === null) return;
  // A merge that devd read the checks of rests on those reads: the finish accepts it, no verdict is stored.
  if (none && mergeOnlyHolds(ctx.store, card, { noEnvironmentNow: true })) return;
  ctx.store.recordPmvVerdict(
    { card_id: CardId.parse(card), commit_sha: commit, verdict: "PASS", criteria: "[]" },
    NO_USAGE,
  );
}

/** True for a card that is in no release plan, or is the first card of its plan. */
const leadsRelease = (card: string, plan: ReleasePlan | undefined): boolean =>
  plan === undefined || plan.cards[0]?.card === card;

/** The time the tracker last changed the card, as the pass's card cache holds it; 0 when it holds none. */
function cardUpdatedAt(ctx: TickCtx, project: string, card: string): number {
  const connection = ctx.config.projects?.[project]?.connection;
  const id = CardId.safeParse(card);
  if (connection === undefined || !id.success) return 0;
  try {
    const text = ctx.store.tickCachedCard(connection, trackerIdOf(card));
    const detail: unknown = text === null ? null : JSON.parse(text);
    const at = z.looseObject({ updatedAt: z.number() }).safeParse(detail);
    return at.success ? at.data.updatedAt : 0;
  } catch {
    return 0;
  }
}

const unreadableError = (reason: string): string =>
  `the card's criteria cannot be read, so no verifier starts and no PASS is stored: ${reason}`;

/**
 * True when the criteria of the card were found unreadable at the card's current update time: they
 * are not read again until that time changes. The pass still counts as one failure of the card, so
 * its blocker opens as before. A card the cache does not hold has no update time and is read.
 */
function unreadableHeld(ctx: TickCtx, project: string, card: string): boolean {
  const updated_at = cardUpdatedAt(ctx, project, card);
  if (updated_at === 0) return false;
  try {
    const last = ctx.store.cardEventsOfKind(card, UNREADABLE_CRITERIA).at(-1);
    if (last?.data.updated_at !== updated_at || typeof last.data.reason !== "string") return false;
    observeCardFailure(
      ctx.store,
      project,
      card,
      "card",
      unreadableError(last.data.reason),
      ctx.config,
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * A landed card whose criteria cannot be read has nothing to verify and gets no PASS: it holds.
 * The hold is noted with the card's `updated_at` and the reason; the same note is not made again
 * until one of them changes, so a pass that meets the same card writes nothing.
 */
function noteUnreadableCriteria(ctx: TickCtx, project: string, card: string, reason: string): void {
  const updated_at = cardUpdatedAt(ctx, project, card);
  const error = unreadableError(reason);
  try {
    const last = ctx.store.cardEventsOfKind(card, UNREADABLE_CRITERIA).at(-1);
    if (last?.data.updated_at === updated_at && last.data.reason === reason) {
      // The same hold: no note is written, but the pass still counts as one failure of the card.
      observeCardFailure(ctx.store, project, card, "card", error, ctx.config);
      return;
    }
    ctx.store.appendEvent(UNREADABLE_CRITERIA, { card, updated_at, reason });
  } catch {
    // A note that cannot be written is only a repeat of the hold.
  }
  recordErrorOnce(ctx, project, card, "card", error);
}

const UNREADABLE_CRITERIA = "verify.criteria-unreadable";

/** The criteria a verifier checks; null while the card's criteria cannot be read (the hold is noted). */
function criteriaOrHold(ctx: TickCtx, project: string, card: string): number[] | null {
  if (unreadableHeld(ctx, project, card)) return null;
  const read = storedVerifierCriteria(ctx.store, card);
  if (read.ok) return read.value;
  noteUnreadableCriteria(ctx, project, card, read.error);
  return null;
}

/** One landing of the project that is not finished: the next step of its verifier loop. */
async function stepOf(
  ctx: TickCtx,
  project: string,
  card: string,
  commit: string,
  repo: string,
  landing: NewestLanding | null,
  resume: ResumeEngineer,
  plan?: ReleasePlan,
): Promise<void> {
  const wanted = criteriaOrHold(ctx, project, card);
  if (wanted === null) return;
  const verdict = ctx.store.getPmvVerdict(card, commit);
  if (wanted.length === 0) {
    if (verdict === null) await passWhenDeployed(ctx, project, card, commit, repo);
    return;
  }
  if (checkHolds(ctx.store, card, commit)) return;
  const live = verifierOf(ctx.store, card);
  if (currentVerificationVerdict(ctx.store, card, commit, live) === null) {
    if (live !== undefined) keepVerifier(ctx, project, live);
    // The first card of a release walks first and starts the one session; the others wait for it.
    else if (!handedToTl(ctx.store, card) && leadsRelease(card, plan))
      await startVerifier(ctx, project, card, commit, repo, landing, wanted, "fleet", resume, plan);
    return;
  }
  // A release session stays up while another of its cards has no verdict.
  if (live !== undefined && membersWithoutVerdict(ctx.store, live).length > 0) return;
  if (live !== undefined && !(await stopVerifier(ctx, project, live))) return;
  await afterFail(ctx, project, card, commit, resume);
}

/** A failed local round follows the same repair and resume rules within its budget. */
export async function repairLocalLanding(
  ctx: TickCtx,
  project: string,
  card: string,
  commit: string,
  resume: ResumeEngineer,
): Promise<boolean> {
  if (failedRounds(ctx.store, card) >= MAX_ROUNDS) return false;
  const live = verifierOf(ctx.store, card);
  if (live !== undefined && !(await stopVerifier(ctx, project, live))) return false;
  await afterFail(ctx, project, card, commit, resume);
  return true;
}

const CHECKOUT_GIT_MS = 60_000;

/** The checkouts that a verifier made and that no later removal covers, by machine and path. */
function openCheckouts(store: Store): EventRow[] {
  const removed = new Map<string, number>();
  for (const e of store.eventsOfKind("verifier.removed"))
    removed.set(`${String(e.data.machine)}:${String(e.data.path)}`, e.id);
  const newest = new Map<string, EventRow>();
  for (const e of store.eventsOfKind("verifier.checkout"))
    newest.set(`${String(e.data.machine)}:${String(e.data.path)}`, e);
  return [...newest.entries()]
    .filter(([key, e]) => e.id > (removed.get(key) ?? 0))
    .map(([, e]) => e);
}

/**
 * True while a running or wait-stopped verifier of the card works on the landing of this
 * checkout: the newest start of a verifier of the card names that landing. Such a verifier holds
 * the checkout against a stored verdict of that landing; it does not hold it against a newer landing.
 */
function verifierHolds(ctx: TickCtx, card: string, suffix: string): boolean {
  if (verifierOf(ctx.store, card) === undefined && !verifierWaits(ctx, card)) return false;
  const started = ctx.store.cardEventsOfKind(card, "verify.started").at(-1)?.data;
  if (started === undefined) return true;
  return /^\d+$/.test(suffix)
    ? Number(started.seq) === Number(suffix)
    : String(started.commit).startsWith(suffix);
}

/** True when the landing a checkout was made for has its verdict, or a newer landing replaced it. */
function checkoutSettled(ctx: TickCtx, e: EventRow): boolean {
  const card = String(e.data.card);
  const suffix = String(e.data.suffix);
  const commit = String(e.data.commit);
  // The checkout of a rehearsal is done with once its request has a result.
  const rehearsal = /^rehearsal-(\d+)$/.exec(suffix);
  if (rehearsal !== null) return resultOf(ctx.store, card, Number(rehearsal[1])) !== null;
  const newest = ctx.store.newestLanding(card);
  const numbered = /^\d+$/.test(suffix);
  const replaced =
    newest !== null &&
    (numbered
      ? newest.seq !== Number(suffix)
      : newest.commit !== null && !newest.commit.startsWith(suffix));
  // A newer landing replaces the checkout even while a verifier of the older landing still works in it.
  if (replaced) return true;
  if (verifierHolds(ctx, card, suffix)) return false;
  const landed = numbered ? ctx.store.landingBySeq(card, Number(suffix))?.commit : null;
  return [commit, landed].some(
    (c) => c != null && currentVerificationVerdict(ctx.store, card, c, undefined) !== null,
  );
}

/** Removes one checkout through git on its machine; true when it is gone. */
async function removeCheckoutOf(ctx: TickCtx, e: EventRow): Promise<boolean> {
  const machine = String(e.data.machine);
  const git = machine === "hq" ? ctx.life.git : ctx.life.gitOn?.(machine);
  if (git === undefined) return false;
  const cwd = String(e.data.clone);
  const path = String(e.data.path);
  const removed = await git({
    cwd,
    args: ["worktree", "remove", "--force", path],
    timeoutMs: CHECKOUT_GIT_MS,
  });
  if (removed.ok && removed.value.exitCode === 0) return true;
  // A path that git no longer lists, or that is gone, only needs the list pruned.
  const known =
    removed.ok && /is not a working tree|No such file|does not exist/.test(removed.value.stderr);
  if (!known) return false;
  const pruned = await git({ cwd, args: ["worktree", "prune"], timeoutMs: CHECKOUT_GIT_MS });
  return pruned.ok && pruned.value.exitCode === 0;
}

/**
 * Removes each verifier checkout whose landing is settled: its verdict is stored, or a newer
 * landing of the card replaced it. A checkout of a wait-stopped or running verifier stays.
 */
export async function settleVerifierCheckouts(ctx: TickCtx): Promise<void> {
  for (const e of openCheckouts(ctx.store)) {
    const card = String(e.data.card);
    try {
      if (!checkoutSettled(ctx, e) || !(await removeCheckoutOf(ctx, e))) continue;
      ctx.store.appendEvent("verifier.removed", {
        card,
        machine: String(e.data.machine),
        path: String(e.data.path),
      });
    } catch (x) {
      recordError(ctx, "", card, "card", x);
    }
  }
}

/**
 * The rule that verifies a landed card. For each landing of the project that is not finished:
 * with no post-merge criterion it stores a PASS; with a verdict that holds it leaves the card to
 * the finish rule; with a failed verdict it ends the verifier and sends the card back to its
 * Engineer, or after `MAX_ROUNDS` to the TL; with no verdict it starts a verifier once the
 * landed environment shows the commit. No other session's command takes part.
 */
export async function verifyLanded(
  ctx: TickCtx,
  project: string,
  resume: ResumeEngineer,
): Promise<void> {
  try {
    await verifyEach(ctx, project, resume);
  } finally {
    // After the verdict steps, so a verifier that just reported and was stopped frees its checkout now.
    await settleVerifierCheckouts(ctx);
  }
}

/** The order fields of a landed card whose tracker card cannot be read: no blocks, no priority. */
const UNREAD: Rankable = {
  id: LinearId.parse("UNREAD-0"),
  priority: 0,
  kind: null,
  blocks: [],
  milestone: null,
  milestoneOrder: null,
  projectId: null,
  createdAt: 0,
};

/**
 * The pending landings in start order: a card that gates a started card, then a started card,
 * then the rank keys, then the oldest wait, and the card id only as the last tie. The wait of a
 * card starts at its landing or its latest `verify.reopened`, whichever is later.
 */
async function landingsInOrder(
  ctx: TickCtx,
  project: string,
  landings: readonly MergedLanding[],
): Promise<readonly MergedLanding[]> {
  const open = connectionOf(ctx, project);
  const waitOf = (card: string): number =>
    Math.max(
      ...ctx.store.cardEventsOfKind(card, "card.landed", "verify.reopened").map((e) => e.at),
      0,
    );
  // Only a landing that can start a verifier is ranked: a settled one needs nothing now, so its
  // order fields are not read. It keeps its place after the others, by wait and then by card id.
  if (landings.length < 2) return landings;
  const live = landings.filter((l) => !settledNow(ctx, l.card_id, l.commit_sha));
  let read: StartOrderRead | null = null;
  if (open !== null && live.length > 1) {
    try {
      read = await readStartOrder(
        open,
        live.map((l) => l.card_id),
      );
    } catch {
      // A card whose blocks cannot be read is ordered as a non-blocker.
    }
  }
  const liveSet = new Set(live);
  const fields = (id: string): Rankable => read?.cards.get(id) ?? UNREAD;
  const byWait = (a: MergedLanding, b: MergedLanding): number =>
    waitOf(a.card_id) - waitOf(b.card_id) ||
    (a.card_id < b.card_id ? -1 : a.card_id > b.card_id ? 1 : 0);
  const ranked = [...live].sort(
    (a, b) =>
      compareStart(fields(a.card_id), fields(b.card_id), read?.current ?? new Map(), read?.keys) ||
      byWait(a, b),
  );
  return [...ranked, ...landings.filter((l) => !liveSet.has(l)).sort(byWait)];
}

/**
 * A landed card the pass skipped leaves one `tick.deferral` note that names it. The note is written
 * through `recordError`; a later pass with the same stage and text adds none, until the cause changes.
 */
function noteSkippedLanding(ctx: TickCtx, project: string, card: string, why: TickDeferred): void {
  const error = messageOf(why);
  try {
    const last = ctx.store
      .cardEventsOfKind(card, "tick.deferral")
      .findLast((e) => e.data.stage === "verify");
    if (last?.data.error === error) return;
  } catch {
    // An unreadable history falls back to the note.
  }
  recordError(ctx, project, card, "verify", new TickCallError(error, true));
}

/**
 * True for a landing that the card-key migration hid from this rule: it landed before the
 * migration, a verdict of its commit is stored and no `verify.reopened` came after it. Such a
 * landing was handled while it was hidden; it gets no second round of orders.
 */
function handledBeforeMigration(ctx: TickCtx, card: string, commit: string): boolean {
  const migrated = ctx.store.eventsOfKind("store.card-keys-migrated").at(-1);
  if (migrated === undefined) return false;
  const landed = ctx.store.cardEventsOfKind(card, "card.landed").at(-1);
  if (landed === undefined || landed.id > migrated.id) return false;
  if (ctx.store.getPmvVerdict(card, commit) === null) return false;
  return !ctx.store.cardEventsOfKind(card, "verify.reopened").some((e) => e.id > landed.id);
}

/** One pending card of an installed environment that a release session may take. */
type Candidate = ReleaseCard & { readonly wanted: readonly number[]; readonly repo: string };

/** True while a release session of `release` in `repo` runs or waits: it holds the set of its cards. */
function releaseSessionLive(ctx: TickCtx, repo: string, release: string): boolean {
  const waiting = openWaitStops(ctx);
  return ctx.store
    .listSessions()
    .filter((r) => r.verifier === true && (r.state === "running" || waiting.has(r.session_id)))
    .some((r) => {
      const batch = ctx.store.eventWhere("verify.batch", { session: r.session_id }, "newest");
      return batch?.data.release === release && batch.data.repo === repo;
    });
}

type Ranked = Candidate & { at: number; id: number };

/** Why a card that needs a verifier is left out of the plan of its release. */
type Exclusion = Bar | "resumable";

/** A card of an installed release that starts no verifier now, with the reason. */
type Excluded = { readonly card: string; readonly commit: string; readonly why: Exclusion };

/** True when a card with this landing needs no verifier now: it is held, handed on or has a verdict. */
function settledNow(ctx: TickCtx, card: string, commit: string): boolean {
  return (
    checkHolds(ctx.store, card, commit) ||
    handedToTl(ctx.store, card) ||
    currentVerificationVerdict(ctx.store, card, commit) !== null ||
    verifierHeld(ctx, card)
  );
}

/**
 * The card as a candidate of a release session; null for a card that needs none. A card that
 * cannot start a verifier now is no candidate: it is returned with its reason, and goes through
 * its own step, where its own handler runs.
 */
function candidateOf(
  ctx: TickCtx,
  project: string,
  l: MergedLanding,
): { repo: string; cand: Ranked | Excluded } | null {
  const { card_id: card, commit_sha: commit } = l;
  if (handledBeforeMigration(ctx, card, commit)) return null;
  const landing = ctx.store.newestLanding(card);
  const repo = verifierRepository(ctx.config, ctx.store, card, landing) ?? l.repo;
  if (verifierProject(ctx.config, ctx.store, card, repo, landing) !== project) return null;
  const env = repoEnvironment(repo);
  if (!env.ok || env.value === undefined || !isInstalledEnvironment(env.value)) return null;
  const wanted = storedVerifierCriteria(ctx.store, card);
  if (!wanted.ok || wanted.value.length === 0 || landing === null) return null;
  if (settledNow(ctx, card, commit)) return null;
  const why =
    startBar(ctx, card, commit, landing).bar ?? (resumable(ctx, card) ? "resumable" : null);
  if (why !== null) return { repo, cand: { card, commit, why } };
  const landed = ctx.store.cardEventsOfKind(card, "card.landed").at(-1);
  return {
    repo,
    cand: {
      card,
      commit,
      seq: landing.seq,
      wanted: wanted.value,
      repo,
      at: landed?.at ?? 0,
      id: landed?.id ?? 0,
    },
  };
}

/** The pending cards of one repo of an installed environment: those that need a verifier, and the rest. */
type RepoCards = { readonly cands: Ranked[]; readonly excluded: Excluded[] };

/** The pending cards of installed environments, by repo. */
function releaseCandidates(
  ctx: TickCtx,
  project: string,
  landings: readonly MergedLanding[],
): Map<string, RepoCards> {
  const byRepo = new Map<string, RepoCards>();
  for (const l of landings) {
    try {
      const c = candidateOf(ctx, project, l);
      if (c === null) continue;
      const cards = byRepo.get(c.repo) ?? { cands: [], excluded: [] };
      byRepo.set(c.repo, cards);
      if ("why" in c.cand) cards.excluded.push(c.cand);
      else cards.cands.push(c.cand);
    } catch {
      // A card that cannot be read is verified by itself, and its error is recorded there.
    }
  }
  return byRepo;
}

/**
 * The plan of one repo: its candidates whose commit is in the tag of the installed version, oldest
 * landing first, and the excluded cards whose commit is in that tag too. No plan when the tag of
 * the installed version is absent or holds no candidate. A card of an older release is a candidate
 * like any other: its commit is in the tag of every later version.
 */
async function planOf(
  ctx: TickCtx,
  repo: string,
  { cands, excluded }: RepoCards,
  inTag: NonNullable<TickCtx["seams"]["inTag"]>,
): Promise<{ plan: ReleasePlan | null; version: string; skipped: Excluded[] } | null> {
  const { version, why } = await installedVersionOf(ctx);
  if (version === null) throw new TickCallError(why ?? "installed version unreadable", true);
  const held = await inTag(
    repo,
    version,
    [...cands, ...excluded].map((c) => c.commit),
  );
  if (held === null) return null;
  const cards = cands
    .filter((c) => held.includes(c.commit))
    .sort((a, b) => a.at - b.at || a.id - b.id);
  return {
    plan: cards.length === 0 ? null : { release: version, repo, cards },
    version,
    skipped: excluded.filter((c) => held.includes(c.commit)),
  };
}

/** One `verify.plan-skip` for each landing and reason of a card that the plan leaves out. */
function recordPlanSkip(ctx: TickCtx, release: string, c: Excluded): void {
  const noted = ctx.store
    .landedEventsOfKind(c.card, "verify.plan-skip")
    .some((e) => e.data.commit === c.commit && e.data.reason === c.why);
  if (!noted)
    ctx.store.appendEvent("verify.plan-skip", {
      card: c.card,
      commit: c.commit,
      release,
      reason: c.why,
    });
}

/**
 * The release sessions to start. In a repo whose environment is the installed devd, the cards of
 * the installed release are the pending cards that need a verifier and whose landing commit is in
 * the tag of that version, whatever release they landed in. They are walked oldest landing first,
 * never by id. Each card maps to its plan, or to the reason it waits: a running session of the
 * release holds it. A card of no entry is verified by itself; one that cannot start a verifier
 * now is out of the plan and leaves one record.
 */
async function releasePlans(
  ctx: TickCtx,
  project: string,
  landings: readonly MergedLanding[],
): Promise<Map<string, ReleasePlan | string>> {
  const out = new Map<string, ReleasePlan | string>();
  const inTag = ctx.seams.inTag;
  if (inTag === undefined) return out;
  for (const [repo, cards] of releaseCandidates(ctx, project, landings)) {
    try {
      const planned = await planOf(ctx, repo, cards, inTag);
      if (planned === null) continue;
      for (const c of planned.skipped) recordPlanSkip(ctx, planned.version, c);
      const { plan } = planned;
      if (plan === null) continue;
      const live = releaseSessionLive(ctx, repo, plan.release);
      const wait = `release ${plan.release} has a verifier session that holds its cards`;
      for (const c of plan.cards) out.set(c.card, live ? wait : plan);
    } catch {
      // A read that fails leaves the cards to the per-card step, which says why it waits.
    }
  }
  return out;
}

/**
 * A reopen newer than the open wait stop of a card's verifier closes that stop, so the pass can
 * start a new verifier. A stop with no newer reopen stays open until its reply or its end.
 */
function closeWaitsOfReopened(ctx: TickCtx, project: string): void {
  for (const [session, stop] of openWaitStops(ctx)) {
    const row = ctx.store.getSession(session);
    if (row?.verifier !== true || row.card_id === null || row.project !== project) continue;
    const reopen = ctx.store.cardEventsOfKind(row.card_id, "verify.reopened").at(-1);
    if (reopen === undefined || reopen.id <= stop.id) continue;
    ctx.store.appendEvent("tick.stop-closed", {
      stop: stop.id,
      session,
      card: stop.card,
      reason: "reopened",
    });
  }
}

async function verifyEach(ctx: TickCtx, project: string, resume: ResumeEngineer): Promise<void> {
  const connection = ctx.config.projects?.[project]?.connection;
  if (connection === undefined) return;
  const pending = new Set(pendingCards(ctx, connection));
  const open = ctx.store
    .mergedLandings()
    .filter((l) => pending.has(l.card_id) && !hasLocalSupervisor(ctx.store, project, l.card_id));
  closeWaitsOfReopened(ctx, project);
  await reopenHeld(ctx, project, open);
  for (const l of open) reopenForCriteriaText(ctx, project, l.card_id, l.commit_sha);
  const waiting = open.filter((l) => !undeployableNoted(ctx, l.card_id, l.commit_sha));
  const plans = await releasePlans(ctx, project, waiting);
  for (const { card_id: card, commit_sha: commit, repo: recordedRepo } of await landingsInOrder(
    ctx,
    project,
    waiting,
  )) {
    try {
      const plan = plans.get(card);
      if (typeof plan === "string") throw new TickDeferred(`no verifier yet: ${plan}`);
      if (handledBeforeMigration(ctx, card, commit))
        throw new TickDeferred(
          "this landing predates the card-key migration and its verdict is stored with no reopen; no order is given",
        );
      const landing = ctx.store.newestLanding(card);
      const repo = verifierRepository(ctx.config, ctx.store, card, landing) ?? recordedRepo;
      if (verifierProject(ctx.config, ctx.store, card, repo, landing) === project)
        await stepOf(ctx, project, card, commit, repo, landing, resume, plan);
    } catch (e) {
      if (e instanceof TickDeferred) {
        noteSkippedLanding(ctx, project, card, e);
        continue;
      }
      recordError(ctx, project, card, "card", e);
    }
  }
}
