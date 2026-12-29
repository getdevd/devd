import { currentCallScope } from "../core/call-scope.ts";
import { draftRecords } from "../core/card-criteria.ts";
import {
  HQ_MACHINE,
  kitOf,
  preflightAllPaths,
  projectNamespace,
  standaloneInstall,
  startWithoutTl,
  tickCloseoutMaxAgeDays,
} from "../core/config.ts";
import { type CloseoutEntry, type CloseoutsState, closeoutsFold } from "../core/folds/closeouts.ts";
import {
  CardId,
  cardKey,
  cardRefSafe,
  engineerName,
  LinearId,
  storedKey,
  trackerIdOf,
  trackerIdSafe,
} from "../core/ids.ts";
import { issueAllowlistConfigured, issueListed } from "../core/issue-allowlist.ts";
import type { MessageKind } from "../core/message-kinds.ts";
import { cardOwnerNeeds } from "../core/owner-need.ts";
import { isHeldRefusal } from "../core/provider-hold.ts";
import {
  landedVerifierRepoKeys,
  projectRepositories,
  repoLines,
  repositoryKeyForPath,
  resolveCardRepos,
} from "../core/repositories.ts";
import type { Result } from "../core/result.ts";
import {
  evidenceApproval,
  evidenceMembershipRefusal,
  projectEvidence,
  requiresEvidenceMembership,
} from "../core/spec-evidence.ts";
import type { MessageRow, NewestLanding, SessionRow } from "../core/store.ts";
import { closedForDevd } from "../flow/accept.ts";
import { awaitsVerifier, buildsFollowUp } from "../flow/rounds.ts";
import { runCommands } from "../pmv/pmv.ts";
import { isBoxFullReason } from "../remote/worker.ts";
import { hasLanding } from "../sessions/admit.ts";
import { type AutomaticAttempt, inAutomaticFill } from "../sessions/automatic-admission.ts";
import { runnerOf, stopSessionLocked } from "../sessions/lifecycle.ts";
import { leftForLimitOf } from "../sessions/limit-quiet.ts";
import { isHqVerifier, placeEngineer, takesEngineers, unhealthyOf } from "../sessions/place.ts";
import { probeRefOf, refOf } from "../sessions/ref.ts";
import { standaloneSlots } from "../sessions/standalone-slots.ts";
import { heldBy } from "../sessions/target.ts";
import { DEVD_UPDATED_REFUSAL } from "../sessions/versions.ts";
import { WAKE_AFTER_S, WAKE_COOLDOWN_MS } from "../sessions/wake.ts";
import {
  type CardError,
  type CardView,
  commentCard,
  describeCardError,
  type FocusRead,
  focusRefusal,
  focusSet,
  isCanceledState,
  isClosedState,
  isPullAhead,
  judgeBlockers,
  keyIn,
  listCards,
  type OpenConnection,
  openConnection,
  pullAheadReason,
  readCard,
  rememberRead,
  withMilestoneList,
  writeRefusal,
} from "../trackers/cards.ts";
import { DEFAULT_RANK_KEYS } from "../trackers/rank.ts";
import { liveRead } from "../trackers/request-timing.ts";
import type { TrackerCardDetail } from "../trackers/tracker.ts";
import { TickCallError, TickCalls, TickDeferred, tickLimits } from "./calls.ts";
import { backedOff, clearCause, type Episode, openEpisode, recordCheck } from "./cause-backoff.ts";
import { pendingCards } from "./done.ts";
import { reportDeferral, tellFailure } from "./fail.ts";
import { deferredFirst, inLane } from "./fair.ts";
import { spentMark } from "./focus-spent.ts";
import { gateJob, repoKeysOf, startMachines } from "./job-gate.ts";
import { noCloseoutLine } from "./lines.ts";
import { isParked } from "./park.ts";
import {
  budgetEnded,
  type FlagWritten,
  messageOf,
  recordAct,
  recordBlocker,
  recordError,
  recordFlag,
  type TickCtx,
} from "./pass.ts";
import { grantMetKitNeeds, preflightAdmits, preflightSandbox } from "./preflight.ts";
import { rowNamedSession } from "./row-session.ts";
import { dropStart, listStarts, startKeyOf, startState, startUnitsReady } from "./start-unit.ts";
import { unsetKeyReported } from "./unset-keys.ts";
import { idleMinutes } from "./watchdog.ts";

/** A row that has been idle this long (s) and holds a done card is stopped. */
const STOP_IDLE_S = 300;
/** Nudges an Engineer has had in an attempt before the tick stops it for idleness. */
const IDLE_NUDGES = 2;
/** A pending message younger than this (s) defers the idle stop of its reader. */
const PENDING_GRACE_S = WAKE_AFTER_S + WAKE_COOLDOWN_MS / 1000;
/** Pane lines in the TL's ask about a stopped-idle Engineer. */
const ASK_PANE_LINES = 10;
/** A landing older than this (ms) with no closeout is flagged. */
const CLOSEOUT_GRACE_MS = 600_000;
const DAY_MS = 86_400_000;

type Row = Record<string, unknown>;

/** What the spawn rules read of a pass. */
export type SlotCtx = Pick<
  TickCtx,
  | "config"
  | "env"
  | "tracker"
  | "store"
  | "unlocked"
  | "lockLost"
  | "failed"
  | "tally"
  | "unsetOpen"
  | "boxCounts"
  | "machineSize"
  | "tell"
  | "calls"
  | "wakeRead"
  | "groom"
  | "groomUnits"
> & {
  readonly life: Pick<TickCtx["life"], "clock"> &
    Partial<Pick<TickCtx["life"], "runner" | "runnerFor" | "ensure">>;
  readonly seams: Pick<TickCtx["seams"], "spawn"> &
    Partial<Pick<TickCtx["seams"], "worker" | "startUnits">>;
};

/** The longest wait (ms) for one worker's box count. */
const BOX_READ_MS = 15_000;

/**
 * Reads the box ledger count of each running worker that this pass has not read yet, through the
 * existing `worker.live` call. A worker that does not answer stays unknown for the rest of the pass,
 * and is not called again. Does nothing outside a tick pass.
 */
export async function readBoxes(ctx: SlotCtx): Promise<void> {
  const counts = ctx.boxCounts;
  const live = ctx.seams.worker?.live;
  if (counts === undefined || live === undefined) return;
  for (const [alias] of Object.entries(ctx.config.machines ?? {})) {
    if (alias === HQ_MACHINE || counts.has(alias)) continue;
    if ((ctx.store.getMachinePower(alias)?.state ?? "running") !== "running") continue;
    counts.set(alias, null);
    try {
      const reply = await live(alias, BOX_READ_MS);
      if (reply.ok && reply.value.result === "ok" && reply.value.box !== undefined)
        counts.set(alias, reply.value.box);
    } catch {
      // The count stays unknown: no slot is claimed on this worker in this pass.
    }
  }
}

const text = (v: unknown): string | null => (typeof v === "string" ? v : null);

/**
 * True when the card is closed for devd (`closedForDevd`), or its state cannot be read (an
 * error is recorded). False when it is not, or the project has no connection.
 */
export async function cardIsDone(ctx: TickCtx, project: string, card: string): Promise<boolean> {
  const open = connectionOf(ctx, project);
  if (open === null) return false;
  const id = cardRefSafe(card);
  if (!id.success) return false;
  // A skip only: a stale answer delays one resume by a pass. The resume itself reads the card
  // live when it starts a session.
  const read = await readCard(open, id.data);
  if (!read.ok) {
    recordError(ctx, project, card, "card", describeCardError(read.error));
    return true;
  }
  return closedForDevd(ctx.store, open, card, read.value.state);
}

/**
 * True when the card is in verify: it landed and awaits its verifier, so its Engineer has
 * stopped by design. The answer comes from devd's own record and costs no tracker read.
 */
export function cardInVerify(ctx: Pick<TickCtx, "store">, card: string): boolean {
  return awaitsVerifier(ctx.store, card);
}

/**
 * True when the card landed and its landing needs no Engineer: no Engineer has run since, and
 * the verifier gave no verdict that sends it back (a FAIL has the Engineer fix the card). Such
 * a card's Engineer is done for good, so no rule looks for it or resumes it.
 */
export function cardLanded(ctx: Pick<TickCtx, "store">, card: string): boolean {
  const id = CardId.safeParse(card);
  if (!id.success) return false;
  const commit = ctx.store.landingCommit(id.data);
  if (commit === null || buildsFollowUp(ctx.store, card)) return false;
  const verdict = ctx.store.getPmvVerdict(card, commit)?.verdict;
  return verdict === undefined || verdict === "PASS";
}

/** The project's connection: null when it has none or cannot be opened (an error is recorded). */
export function connectionOf(ctx: SlotCtx, project: string): OpenConnection | null {
  const open = openConnection(ctx.config, project, ctx.env, ctx.tracker);
  if (open.ok) return withMilestoneList(ctx.store, open.value);
  if (open.error.kind === "no-connection") return null;
  const error = describeCardError(open.error);
  if (open.error.kind === "missing-api-key") {
    if (unsetKeyReported(ctx, open.error.connection, ctx.unsetOpen)) return null;
    const written = ctx.tally.errorEvents;
    recordError(ctx, project, null, "card", error, {
      connection: open.error.connection,
      variable: open.error.env,
    });
    if (ctx.tally.errorEvents > written) ctx.unsetOpen?.add(open.error.connection);
    return null;
  }
  recordError(ctx, project, null, "card", error);
  return null;
}

const finished = (row: Row): boolean =>
  (row.state === "running" || row.state === "waiting-in-hook") &&
  (row.attention === "quiet" || row.attention === "ok") &&
  typeof row.idle_s === "number" &&
  row.idle_s >= STOP_IDLE_S &&
  row.tool_running === false;

const hasStopAct = (ctx: Pick<TickCtx, "store">, key: string): boolean =>
  ctx.store.eventsWithKey("tick.act", key).some((e) => e.data.action === "stop");

/** True when the tracker shows the card canceled; false when it cannot be read. */
async function cardCanceled(open: OpenConnection, card: string): Promise<boolean> {
  const id = cardRefSafe(card);
  if (!id.success) return false;
  // The pass's answer finds the candidate; only a canceled one is confirmed live, before the end.
  const first = await readCard(open, id.data);
  if (!first.ok || !isCanceledState(open, first.value.state)) return false;
  const read = await liveRead(() => readCard(open, id.data));
  return read.ok && isCanceledState(open, read.value.state);
}

/**
 * A scan row with no session is an error only for a card in a state that has an Engineer. A card
 * whose rows are all ended raises none; a card the tracker shows canceled is ended here.
 */
async function noSessionError(
  ctx: TickCtx,
  project: string,
  open: OpenConnection,
  card: string,
  machine: string,
): Promise<void> {
  if (cardEnded(ctx, card)) return;
  // A landed card has no Engineer to find.
  if (cardLanded(ctx, card)) return;
  if (await cardCanceled(open, card)) {
    ctx.store.endCard(card, "canceled");
    return;
  }
  recordError(ctx, project, card, "session", `no session for ${card} on ${machine}`);
}

/** True when the card has rows and every one is `ended`. */
export function cardEnded(ctx: Pick<TickCtx, "store">, card: string): boolean {
  const rows = ctx.store.listSessions().filter((r) => r.card_id === card);
  return rows.length > 0 && rows.every((r) => r.state === "ended");
}

/** Ends the card when the tracker shows it canceled now, not only in the pass's earlier answer. */
async function endIfCanceledNow(
  ctx: TickCtx,
  project: string,
  open: OpenConnection,
  card: string,
  id: Parameters<typeof readCard>[1],
): Promise<void> {
  const live = await liveRead(() => readCard(open, id));
  if (!live.ok) recordError(ctx, project, card, "card", describeCardError(live.error));
  else if (isCanceledState(open, live.value.state)) ctx.store.endCard(card, "canceled");
}

async function stopRow(ctx: TickCtx, project: string, open: OpenConnection, row: Row) {
  const card = text(row.card_id);
  const machine = text(row.machine);
  if (card === null || machine === null) throw new Error("scan row has no card_id or machine");
  // A card in verify has no Engineer to stop: its row makes no session lookup.
  if (cardInVerify(ctx, card)) return;
  const session: SessionRow | undefined = rowNamedSession(ctx.store, card, machine, row.address);
  // A verifier of a landed card runs on after the card closes; its scan row stops nothing.
  if (session?.verifier === true) {
    const key = `handoff-kept:${session.session_id}`;
    ctx.logger?.log({ kind: "tick_keep", rule: "handoff", session: session.session_id, card });
    if (!ctx.store.hasTickAct(key))
      recordAct(ctx, project, { key, card, session: session.session_id, action: "skip" });
    return;
  }
  if (session === undefined) {
    await noSessionError(ctx, project, open, card, machine);
    return;
  }
  const key = `stop:${session.session_id}`;
  if (hasStopAct(ctx, key)) return;
  const id = cardRefSafe(card);
  if (!id.success) return;
  const read = await readCard(open, id.data);
  if (!read.ok) {
    recordError(ctx, project, card, "card", describeCardError(read.error));
    return;
  }
  // A canceled card ends here, with its sessions, waits, asks and backoffs, in one step.
  if (isCanceledState(open, read.value.state)) {
    await endIfCanceledNow(ctx, project, open, card, id.data);
    return;
  }
  // A Done that devd's own record does not accept leaves the Engineer running: `devd pmv` may run.
  if (!closedForDevd(ctx.store, open, card, read.value.state)) return;
  try {
    const stopped = await stopSessionLocked(
      session.session_id,
      ctx.life,
      undefined,
      undefined,
      undefined,
      { name: "finish", why: `card ${card} is closed` },
    );
    if (!stopped.ok) {
      recordError(ctx, project, card, "stop", `stop failed: ${stopped.error.kind}`);
      return;
    }
  } catch (e) {
    recordError(ctx, project, card, "stop", e);
    return;
  }
  recordAct(ctx, project, { key, card, session: session.session_id, action: "stop" });
}

/** Rule 1: stops each finished Engineer whose card is in the done state. */
export async function stopFinished(
  ctx: TickCtx,
  project: string,
  rows: readonly Row[],
): Promise<void> {
  const candidates = rows.filter(finished);
  if (candidates.length === 0) return;
  inLane(ctx, "stop");
  const open = connectionOf(ctx, project);
  if (open === null) return;
  for (const row of deferredFirst(ctx, candidates, (r) => text(r.card_id))) {
    if (budgetEnded(ctx)) break;
    try {
      await stopRow(ctx, project, open, row);
    } catch (e) {
      if (e instanceof TickDeferred) continue;
      recordError(ctx, project, text(row.card_id), "row", e);
    }
  }
}

/** What the idle Engineer rule reads of a pass. */
type IdleCtx = Pick<TickCtx, "store" | "life" | "tally" | "failed" | "calls"> & {
  readonly config?: TickCtx["config"];
};

/** The idle-limit rule stops an Engineer that is not a verifier, so the nudge rule leaves it alone. */
const idleLimitOwns = (ctx: IdleCtx, row: SessionRow): boolean =>
  ctx.config !== undefined && row.verifier !== true && idleMinutes(ctx.config) > 0;

/**
 * The pending messages of an Engineer that are old enough not to defer its idle stop, or
 * null when its stop is not due: it is not live, idle long enough, nudged twice, without an
 * outcome in this attempt, an open ask or a pending message younger than `PENDING_GRACE_S`.
 */
function idleStopDue(ctx: IdleCtx, sessionId: string): readonly MessageRow[] | null {
  const { store } = ctx;
  const row = store.getSession(sessionId);
  if (row === null || row.status === "gone" || row.role !== "engineer") return null;
  if (row.idle_since === null || row.stopping_since !== null) return null;
  if (row.wait_reason != null || leftForLimitOf(ctx, row)) return null;
  const now = ctx.life.clock.now();
  if (now - row.idle_since < STOP_IDLE_S * 1000) return null;
  if (row.nudges_in_attempt !== IDLE_NUDGES) return null;
  const attempt = store.sessionAttempt(sessionId);
  const outcome = store
    .sessionEvents(sessionId)
    .some((e) => (e.kind === "card.done" || e.kind === "card.blocked") && e.id > attempt);
  if (outcome) return null;
  const addrs = heldBy(row);
  if (store.unansweredAsksFrom(addrs).length > 0) return null;
  const pending = store.pendingMessages(addrs);
  if (pending.some((m) => now - m.created_at < PENDING_GRACE_S * 1000)) return null;
  return pending;
}

/**
 * True when the runner reads the session's pane with no tool running and quiet for `quietS`;
 * null and errors defer.
 */
export async function toolFree(ctx: IdleCtx, row: SessionRow, quietS = 0): Promise<boolean> {
  const read = await runnerOf(row, ctx.life).activity(refOf(row));
  return read.ok && read.value.tool_running === false && read.value.quiet_s >= quietS;
}

/** Persist a confirmed idle stop against the verifier start that owned the slot. */
export function pauseIdleVerifier(ctx: IdleCtx, row: SessionRow, card: string): void {
  // A missing/crashed process is not a confirmed idle stop. Bind the pause to
  // this session's start, never to a landing that arrived while stopping it.
  if (row.verifier === true && ctx.store.getSession(row.session_id)?.exit_reason === "idle") {
    const start = ctx.store.eventWhere(
      "verify.started",
      { card, session: row.session_id },
      "newest",
    );
    if (typeof start?.data.seq === "number" && typeof start.data.commit === "string")
      ctx.store.appendEvent("verify.idle-paused", {
        card,
        session: row.session_id,
        started: start.id,
        seq: start.data.seq,
        commit: start.data.commit,
        reminders: row.nudges_in_attempt,
        reason:
          "Verifier stopped idle after 2 reminders with no declared wait or active work. Verification remains pending; reopen verification to resume this landing.",
      });
  }
}

/** Stops one Engineer that is idle after its nudges, and asks the TL. */
async function stopIdleRow(ctx: IdleCtx, project: string, row: SessionRow): Promise<void> {
  const card = row.card_id ?? "";
  const key = `stop:${row.session_id}`;
  if (hasStopAct(ctx, key) || idleStopDue(ctx, row.session_id) === null) return;
  if (row.verifier !== true && awaitsVerifier(ctx.store, card)) return;
  if (!(await toolFree(ctx, row))) return;
  const seen: { pending: readonly MessageRow[] | null } = { pending: null };
  const marked = ctx.store.markStopping(row.session_id, () => {
    seen.pending = idleStopDue(ctx, row.session_id);
    return seen.pending !== null;
  });
  if (!marked || seen.pending === null) return;
  const clear = (): void => ctx.store.clearStopping(row.session_id);
  try {
    const pane = await runnerOf(row, ctx.life).pane(refOf(row), ASK_PANE_LINES);
    if (!(await toolFree(ctx, row))) return clear();
    const stopped = await stopSessionLocked(
      row.session_id,
      ctx.life,
      "idle",
      undefined,
      undefined,
      {
        name: "idle",
        why: "the session is idle with no tool running",
        onConfirmedStop: () => pauseIdleVerifier(ctx, row, card),
      },
    );
    if (!stopped.ok) {
      clear();
      recordError(ctx, project, card, "stop", `idle stop failed: ${stopped.error.kind}`);
      return;
    }
    const ids = seen.pending.map((m) => m.id);
    ctx.store.sendOnce(
      "tick.idle-ask",
      { key, card },
      {
        kind: "engineer-idle-ask",
        type: "ask",
        to: `tl:${project}`,
        text: `${engineerName(storedKey(card))} stopped idle after 2 nudges. Pending messages: ${ids.length === 0 ? "none" : ids.join(", ")}. Last lines: ${pane.ok ? pane.value.trimEnd() : "(pane unreadable)"}. Resume it, rewrite the card, or stop it.`,
      },
    );
  } catch (e) {
    clear();
    recordError(ctx, project, card, "stop", e);
    return;
  }
  recordAct(ctx, project, { key, card, session: row.session_id, action: "stop" });
}

/** Seconds a session may idle with a background command running before it is nudged. */
const HUNG_COMMAND_S = 600;

/** The unfinished-card reminder previously sent by the Stop hook. */
export function idleNudgeText(card: string, commandRuns = false): string {
  const base = `Card ${card} is not finished, and this turn ended without devd done, devd stuck or devd ask. If work is left, continue it. If you wait for something, say what with devd waiting "<what>". Use devd ask only for a question that a human must answer. If you cannot go on, run devd stuck with the reason. If a background task of yours still runs, say what it is with devd waiting, or end the turn.`;
  if (!commandRuns) return base;
  return `${base} A background command of this session has not ended. Read its output. If it hangs, for example on input that never comes, end it.`;
}

/** Queue idle reminders before applying the existing two-nudge stop rule. */
export async function nudgeIdleEngineer(ctx: IdleCtx, project: string): Promise<void> {
  for (const row of ctx.store.runningSessions()) {
    if (budgetEnded(ctx)) break;
    if (!nudgeable(ctx, row, project)) continue;
    const read = await runnerOf(row, ctx.life).activity(refOf(row));
    // An unreadable activity sends nothing.
    if (!read.ok || read.value.tool_running === null) continue;
    const running = read.value.tool_running === true;
    // A running command is nudged late and also when the idle limit owns the session: the
    // limit and the stop rules never stop it.
    if (!running && idleLimitOwns(ctx, row)) continue;
    ctx.store.nudgeIdle(
      row.session_id,
      heldBy(row),
      IDLE_NUDGES,
      idleNudgeText(row.card_id ?? "", running),
      (running ? HUNG_COMMAND_S : STOP_IDLE_S) * 1000,
    );
  }
}

/** True when the row is an Engineer of the project that has idled long enough for a reminder. */
function nudgeable(ctx: IdleCtx, row: SessionRow, project: string): boolean {
  if (row.role !== "engineer" || row.project !== project || row.card_id === null) return false;
  if (row.wait_reason != null || leftForLimitOf(ctx, row)) return false;
  if (row.verifier !== true && awaitsVerifier(ctx.store, row.card_id)) return false;
  return row.idle_since !== null && ctx.life.clock.now() - row.idle_since >= STOP_IDLE_S * 1000;
}

/**
 * Rule 1c: stops each running Engineer that is idle after its 2 nudges with no tool running,
 * and asks the TL. It re-reads every condition under the stopping mark; a tool reading of
 * `null` always defers.
 */
export async function stopIdleEngineer(ctx: IdleCtx, project: string): Promise<void> {
  const rows = ctx.store
    .runningSessions()
    .filter(
      (r) =>
        r.role === "engineer" &&
        r.project === project &&
        r.card_id !== null &&
        !idleLimitOwns(ctx, r),
    );
  for (const row of rows) {
    if (budgetEnded(ctx)) break;
    try {
      await stopIdleRow(ctx, project, row);
    } catch (e) {
      recordError(ctx, project, row.card_id, "row", e);
    }
  }
}

/** The refusal of a card that no machine fits (`no-fit`). */
export const NO_FIT_REFUSED = "devd spawn: refused no-fit:";

const NO_FREE_MACHINE = "devd spawn: refused no-free-machine:";

/**
 * What a placement of the card reads: the machine table, the machine checks and needs, the
 * running sessions and the card text. A change in any of them can lift a refusal.
 */
export function placementSeen(ctx: SlotCtx, card: string): string {
  const { store } = ctx;
  return JSON.stringify([
    ctx.config.machines,
    store.machineChecks(),
    store.listMachineNeeds(),
    store.listMachinePower().map((r) => [r.machine, r.state]),
    // A change of a worker's health lifts a refusal at once, inside the longer wait.
    [...unhealthyOf(store, ctx.config.machines)],
    store.runningSessions().map((r) => [r.name, r.machine]),
    store.latestCardText(card)?.saved_at ?? 0,
  ]);
}

const CAPACITY_NOTE = /^[^\s:;]+: (?:full \(.*\)|load [\d.]+ above \d+ cores)$/;

/**
 * True when every machine in a no-free-machine refusal is full, over its load limit or not
 * healthy in the store (`unhealthy`: devd repairs it, or asks the owner once): the card waits
 * for a worker. Any other cause (not in the config, no clone, disk, a healthy worker with
 * another devd or one that does not answer) is a fault.
 */
export function isCapacityWait(line: string, unhealthy: ReadonlyMap<string, string>): boolean {
  if (!line.startsWith(NO_FREE_MACHINE)) return false;
  let detail = line.slice(NO_FREE_MACHINE.length).trim();
  const end = detail.indexOf(". Valid:");
  if (end >= 0) detail = detail.slice(0, end);
  const down = /\(not reachable: ([^)]*)\)/.exec(detail)?.[1]?.split(", ") ?? [];
  const notes = detail
    .replace(/^no machine has a free slot for \S+/, "")
    .replace(/\(not reachable: [^)]*\)/, "")
    .replace(/[[\]]/g, "")
    .split("; ")
    .map((n) => n.trim())
    .filter((n) => n !== "");
  if (notes.length + down.length === 0) return false;
  const aliasOf = (n: string) =>
    /^([^\s:;]+): /.exec(n)?.[1] ?? /^devd differs on (\S+) \(/.exec(n)?.[1];
  const waits = (n: string) => {
    if (CAPACITY_NOTE.test(n)) return true;
    const alias = aliasOf(n);
    return alias !== undefined && unhealthy.has(alias);
  };
  return down.every((a) => unhealthy.has(a.trim())) && notes.every(waits);
}

/** Refusals of the place a start would run, not of the card: they back off while unchanged. */
const ENVIRONMENT_REFUSALS = [NO_FIT_REFUSED, NO_FREE_MACHINE];

const REFUSED = [
  "devd spawn: refused automatic-fill:",
  "devd spawn: refused hq-full:",
  "devd spawn: refused no-free-machine:",
  "devd spawn: refused: engineer cap ",
  "devd spawn: refused: project cap ",
  // devd was installed during the pass: the next pass runs the new devd and starts the card.
  DEVD_UPDATED_REFUSAL,
];
/** True when the spawn refusal on stderr is the box ledger at its cap, here or on a worker. */
const boxFullStderr = (stderr: string): boolean =>
  stderr.startsWith("devd spawn: refused box-full:") ||
  isBoxFullReason(stderr.split("\n")[0] ?? "");

/** A card that waits for an unmerged base is skipped without a word to the TL. */
export const WAITS = / waits for \S+ \(/;

/**
 * The card has an Engineer that the start path must not replace: an `eng:` row that is not
 * `ended`, or a `spawn:` act with no row, or a `spawn:` act newer than every row. Rows that all
 * ended (the Engineer finished the card) leave nothing to resume, so a reopened card starts anew.
 * A row's time is its last move, else its start or resume. Read fresh each time.
 */
export function hasEngineer(ctx: Pick<SlotCtx, "store">, card: string): boolean {
  const rows = ctx.store.engineerRowsOf(card);
  const acts = ctx.store
    .eventsWithKey("tick.act", `spawn:${card}`)
    .filter((e) => e.data.action === "spawn");
  if (rows.length === 0) return acts.length > 0;
  if (rows.some((r) => r.state !== "ended")) return true;
  const last = Math.max(
    ...rows.map((r) =>
      Math.max(
        r.started_at,
        r.resumed_at ?? 0,
        ctx.store.eventWhere("session.moved", { session: r.session_id }, "newest")?.at ?? 0,
      ),
    ),
  );
  if (acts.some((e) => e.at > last)) return true;
  // A card that landed after its Engineer ended its work waits only for its Done move, unless a
  // move back to todo or backlog came after the Engineer ended: that is a reopen.
  if (!CardId.safeParse(card).success || !hasLanding(ctx.store, card)) return false;
  return !["todo", "backlog"].some(
    (state) => (ctx.store.eventWhere("card.moved", { card, state }, "newest")?.at ?? 0) > last,
  );
}

/** Failed launches in a row that stop auto-launch for a project. */
const LAUNCH_FAILS = 2;
/** A launch stop holds this long; then the tick tries a start again. */
const LAUNCH_STOP_MS = 10 * 60 * 1000;

/** Why fill does not start a Ready card with no spec PASS. */
const NO_SPEC_PASS = "no spec PASS; run the spec review on the card body";

/** Evidence opt-ins require current approval; ordinary reviews keep their prior readiness rule. */
export const specPassed = (
  ctx: Pick<SlotCtx, "store" | "config">,
  card: string,
  project: string | undefined,
): boolean =>
  evidenceApproval(ctx.store, ctx.config, card, project ?? null) ?? ctx.store.specPassed(card);

/** Reuse the actual description when several scheduling checks inspect the same card. */
const schedulingKey = (open: OpenConnection, card: string) => JSON.stringify([open.name, card]);

type SchedulingContext = Pick<SlotCtx, "calls" | "config" | "store">;

export function membershipProject(
  ctx: SchedulingContext,
  open: OpenConnection,
): string | undefined {
  const project = open.devdProject;
  if (project === undefined) return;
  if (
    projectEvidence(ctx.config, project) !== undefined ||
    requiresEvidenceMembership(ctx.config, project)
  )
    return project;
}

export function schedulingCard(
  ctx: SchedulingContext,
  open: OpenConnection,
  card: string,
): Promise<Result<TrackerCardDetail, CardError>> {
  const cache = ctx.calls?.evidenceCardReads;
  if (cache === undefined || membershipProject(ctx, open) === undefined)
    return readCard(open, card);
  const key = schedulingKey(open, card);
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  const read = readCard(open, card).catch((error: unknown) => {
    cache.delete(key);
    throw error;
  });
  cache.set(key, read);
  return read;
}

function currentMembership(
  ctx: SchedulingContext,
  open: OpenConnection,
  project: string,
  card: TrackerCardDetail,
): boolean {
  return (
    evidenceMembershipRefusal(ctx.config, card.id, project, open.name, {
      id: card.projectId,
      name: card.project,
    }) === null
  );
}

/** Omit cards belonging to another project before creating start or grooming suggestions. */
export async function schedulingMembers<T extends { readonly id: string }>(
  ctx: SchedulingContext,
  open: OpenConnection,
  cards: readonly T[],
): Promise<{ readonly members: readonly T[]; readonly complete: boolean }> {
  cards = cards.filter((c) => issueListed(ctx.config, open.devdProject, c.id));
  const project = membershipProject(ctx, open);
  if (project === undefined) return { members: cards, complete: true };
  const confirmed = new Set<string>();
  let complete = true;
  for (const card of deferredFirst(ctx, cards, (item) => item.id)) {
    try {
      const detail = await schedulingCard(ctx, open, card.id);
      if (!detail.ok || detail.value.projectMissing === true) complete = false;
      else if (currentMembership(ctx, open, project, detail.value)) confirmed.add(card.id);
    } catch (error) {
      if (!(error instanceof TickDeferred)) throw error;
      complete = false;
    }
  }
  return { members: cards.filter((card) => confirmed.has(card.id)), complete };
}

export async function currentSpecPassed(
  ctx: SchedulingContext,
  open: OpenConnection,
  card: string,
): Promise<boolean> {
  if (!issueListed(ctx.config, open.devdProject, card)) return false;
  const key = specKey(ctx, open, card);
  const project = membershipProject(ctx, open);
  if (project === undefined) return specPassed(ctx, key, open.devdProject);
  if (!ctx.store.specPassed(key)) return false;
  const detail = await schedulingCard(ctx, open, card);
  if (!detail.ok || detail.value.projectMissing === true) return false;
  return (
    currentMembership(ctx, open, project, detail.value) &&
    (evidenceApproval(ctx.store, ctx.config, key, project, detail.value.description) ?? true)
  );
}

export async function approvedCards(
  ctx: SchedulingContext,
  open: OpenConnection,
  cards: readonly { readonly id: string }[],
): Promise<Set<string>> {
  const approved = new Set<string>();
  try {
    for (const { id } of cards) if (await currentSpecPassed(ctx, open, id)) approved.add(id);
  } catch (error) {
    if (!(error instanceof TickDeferred)) throw error;
  }
  return approved;
}

/**
 * True when two launches in a row failed in the project since the last recovery. The count
 * and the stop come from the `tick.launch` and `tick.launch-stop` events and the sessions
 * table, so a fresh process reads the same answer. An `eng:` session row of the project created
 * after the last stop lifts it. A stop also ends by itself after ten minutes, so the next pass
 * tries a start; two more failures store a new stop.
 */
function launchStopped(ctx: SlotCtx, project: string): boolean {
  const stop = ctx.store
    .eventsOfKind("tick.launch-stop")
    .findLast((e) => e.data.project === project);
  if (stop === undefined || ctx.life.clock.now() - stop.at >= LAUNCH_STOP_MS) return false;
  return !ctx.store
    .listSessions()
    .some((r) => r.project === project && r.name.startsWith("eng:") && r.started_at > stop.at);
}

/** Failed launches of the project in a row, from the last success or stop back. */
function failedInRow(ctx: SlotCtx, project: string): number {
  const stop = ctx.store
    .eventsOfKind("tick.launch-stop")
    .findLast((e) => e.data.project === project);
  let n = 0;
  const launches = ctx.store
    .eventsOfKind("tick.launch")
    .filter((e) => e.data.project === project && (stop === undefined || e.id > stop.id));
  for (const e of launches.toReversed()) {
    if (e.data.ok === true) break;
    n++;
  }
  return n;
}

/** Records one launch outcome; after two failures in a row stops the project and tells the TL once. */
async function recordLaunch(
  ctx: SlotCtx,
  project: string,
  card: string,
  ok: boolean,
  error: string,
): Promise<void> {
  let told = true;
  try {
    ctx.store.appendEvent("tick.launch", { project, card, ok });
    if (ok || failedInRow(ctx, project) < LAUNCH_FAILS) return;
    // A stop that follows an earlier stop with no good start between them is not told again.
    const before = ctx.store
      .eventsOfKind("tick.launch-stop")
      .findLast((e) => e.data.project === project);
    told =
      before === undefined ||
      ctx.store
        .eventsOfKind("tick.launch")
        .some((e) => e.id > before.id && e.data.project === project && e.data.ok === true) ||
      ctx.store
        .listSessions()
        .some(
          (r) => r.project === project && r.name.startsWith("eng:") && r.started_at > before.at,
        );
    ctx.store.appendEvent("tick.launch-stop", { project, error });
  } catch (e) {
    recordError(ctx, project, card, "record", e);
    return;
  }
  if (!told) return;
  await tellTl(
    ctx,
    project,
    card,
    `devd tick: auto-launch stopped after two failed launches: ${error.replace(/\s+/g, " ").trim()}`,
    "launch-stopped",
  );
}

/** Sends the project's TL one line. A failed tell is a `tick.error`. */
async function tellTl(
  ctx: SlotCtx,
  project: string,
  card: string,
  line: string,
  kind: MessageKind,
): Promise<void> {
  try {
    const res = await ctx.tell(["tell", `tl:${project}`, line], undefined, undefined, kind);
    if (res.exitCode !== 0)
      recordError(
        ctx,
        project,
        card,
        "record",
        `tell tl:${project} failed (exit ${res.exitCode}): ${(res.stderr || res.stdout).trim()}`,
      );
  } catch (e) {
    recordError(ctx, project, card, "record", e);
  }
}

/**
 * Rule 2: starts one Engineer per project per pass, for the first ready card that never had
 * one and whose latest spec review is a PASS. It stops after two failed launches in a row.
 */
export const autoSpawnEnabled = (ctx: Pick<SlotCtx, "config">, project: string): boolean =>
  ctx.config.tick?.auto_spawn === true &&
  ctx.config.projects?.[project]?.tick?.auto_spawn !== false;

export type NotStartedReason =
  | "engineer"
  | "held"
  | "dependency"
  | "review"
  | "slots"
  | "park"
  | "preflight"
  | "milestone";

export interface NotStartedInput {
  readonly hasEngineer: boolean;
  readonly specPassed: boolean;
  readonly room: number;
  readonly blocked: boolean;
  readonly held: boolean;
  /** True when the operator parked the card. */
  readonly parked?: boolean;
  /** True when the pre-launch checks of the card have not cleared it. */
  readonly preflight?: boolean;
}

/** Why a Todo card is not started: the first matching reason in a fixed order, or `undefined`. */
export function notStartedReason(input: NotStartedInput): NotStartedReason | undefined {
  if (input.hasEngineer) return "engineer";
  if (input.held) return "held";
  if (input.parked === true) return "park";
  if (input.blocked) return "dependency";
  if (!input.specPassed) return "review";
  if (input.room <= 0) return "slots";
  if (input.preflight === true) return "preflight";
  return undefined;
}

/** True when the pass stops filling. A card with a no-PASS review is commented only while a worker has room. */
async function actOnReason(
  ctx: SlotCtx,
  project: string,
  open: NonNullable<ReturnType<typeof connectionOf>>,
  card: string,
  reason: NotStartedReason | undefined,
  room: number,
): Promise<boolean> {
  if (reason === "slots") return true;
  if (reason !== "review") return false;
  if (room <= 0) return true;
  await commentRefusal(ctx, project, open, card, NO_SPEC_PASS, NO_SPEC_PASS);
  return false;
}

/**
 * Returns a function that appends `tick.not-started` for a card unless the newest such event of
 * the project and card has the same reason. The newest reasons are read once, for all candidates.
 */
function notStartedWriter(
  ctx: SlotCtx,
  project: string,
  cards: readonly string[],
): (card: string, reason: NotStartedReason) => void {
  const latest = ctx.store.latestNotStarted(project, cards);
  return (card, reason) => {
    if (latest.get(card)?.reason === reason) return;
    ctx.store.appendEvent("tick.not-started", { project, card, reason });
    latest.set(card, { reason, at: ctx.life.clock.now() });
  };
}

/** What each gate that blocks a started issue's start says, for the blocker record. */
const GATE_EVIDENCE: Partial<Record<NotStartedReason, string>> = {
  review: `${NO_SPEC_PASS}; the start waits for the spec gate`,
  slots: "no free Engineer slot; the start waits for the slots gate",
  dependency: "a blocking issue is open; the start waits for the dependency gate",
};

/** The gate that stopped a pass over started issues, set by the step that met it. */
interface StopGate {
  why?: string;
}

const STOPPED_EVIDENCE =
  "the start pass stopped at an earlier issue; the blocker or start attempt of that issue says why";
const NO_LIVE_TL_EVIDENCE = "the project has no live TL; the start waits for the TL to run";
const AUTO_SPAWN_OFF_EVIDENCE =
  "automatic start is off; the start waits for tick.auto_spawn in the config and the project";

/**
 * The note of a started issue that cannot start: one `tick.blocker` for the gate, owned by the
 * TL. A parked or owner-held issue and one that has an Engineer get none: they have no step.
 */
function strandedBlocker(
  ctx: SlotCtx,
  project: string,
): (card: string, reason: NotStartedReason) => void {
  return (card, reason) => {
    const evidence = GATE_EVIDENCE[reason];
    if (evidence !== undefined) recordBlocker(ctx, project, card, `tl:${project}`, evidence);
  };
}

/** The reason to record for a skipped card. With no room the slots name every skipped card. */
const recordedReason = (
  found: NotStartedReason | undefined,
  room: number,
): NotStartedReason | undefined =>
  room <= 0 && (found === "engineer" || found === "review") ? "slots" : found;

/** Records a reason once for a card, as the pass writer does. */
function recordNotStarted(
  ctx: SlotCtx,
  project: string,
  card: string,
  reason: NotStartedReason,
): void {
  notStartedWriter(ctx, project, [card])(card, reason);
}

interface Fill {
  readonly open: NonNullable<ReturnType<typeof connectionOf>>;
  readonly repo: string;
  readonly wanted: readonly string[];
  readonly room: number;
  /** The ready blockers in `wanted` of a stranded pass: they get the ready-card skip writer. */
  readonly readyBlockers?: ReadonlySet<string>;
}

/** A started card with no session row, no owner hold and no landing: work that predates the scheduler. */
function strandedOf<T extends { readonly id: string; readonly state: string }>(
  ctx: SlotCtx,
  open: OpenConnection,
  cards: readonly T[],
): T[] {
  const { in_progress, in_review } = open.connection.states;
  // The store holds the card under its key; the tracker gives the bare id.
  return cards.filter((c) => {
    const key = keyIn(open, c.id);
    return (
      (c.state === in_progress || c.state === in_review) &&
      !underEither(key, c.id, (id) => hasEngineer(ctx, id)) &&
      !underEither(key, c.id, (id) => cardOwnerNeeds(ctx.store, id).length > 0) &&
      !underEither(key, c.id, (id) => ctx.store.hasCardDone(id)) &&
      !underEither(key, c.id, (id) => ctx.store.eventExists("card.landed", { card: id }))
    );
  });
}

/** Automatic start is off: a stranded issue still gets one blocker that names the setting. */
function blockAutoOff(
  ctx: SlotCtx,
  project: string,
  wanted: readonly string[],
  parked: ReadonlySet<string>,
): null {
  for (const c of wanted)
    if (!parked.has(c)) recordBlocker(ctx, project, c, `tl:${project}`, AUTO_SPAWN_OFF_EVIDENCE);
  return null;
}

/** The ready cards that gate a started open card, in ready order. */
async function readyBlockers(
  ctx: SlotCtx,
  open: OpenConnection,
  list: typeof listCards,
): Promise<CardView[]> {
  const ready = await list({ store: ctx.store, clock: ctx.life.clock }, open, true);
  // The repair card of a red main goes with the blockers: before the stranded cards.
  return ready.ok
    ? ready.value.filter(
        (c) => c.blocks.some((b) => b.open && b.started) || open.repairCards?.has(c.id) === true,
      )
    : [];
}

/**
 * The cards a pass may start. With a focus list the connection carries the steps of this
 * listing, which the claim check of a pick reads.
 */
async function listForFill(
  ctx: SlotCtx,
  project: string,
  base: OpenConnection,
  stranded: boolean,
  list: typeof listCards,
): Promise<{
  cards: Awaited<ReturnType<typeof listCards>>;
  open: OpenConnection;
  focus: FocusRead | null;
  fallback: string[];
}> {
  const focus: FocusRead | null = stranded ? null : { steps: {}, refused: [] };
  const cards = await list(
    { store: ctx.store, clock: ctx.life.clock },
    base,
    !stranded,
    false,
    undefined,
    ...(focus === null ? [] : [focus]),
  );
  const stepped = focus !== null && base.focusEpics !== undefined;
  if (stepped && cards.ok) recordFocus(ctx, project, focus, base.focusEpics ?? []);
  const withSteps = stepped ? { ...base, focusSteps: focus.steps } : base;
  // The fallback picks: only a project with an `issue_allowlist`, and only cards it lists.
  const fallback = issueAllowlistConfigured(ctx.config, project)
    ? (focus?.fallback ?? []).filter((c) => issueListed(ctx.config, project, c))
    : [];
  return {
    cards,
    open: fallback.length === 0 ? withSteps : { ...withSteps, focusFallback: new Set(fallback) },
    focus,
    fallback,
  };
}

/** One `tick.not-started` with the reason `milestone` for each card the milestone list leaves out. */
function noteOutside(ctx: SlotCtx, project: string, outside: readonly string[]): void {
  if (outside.length === 0) return;
  const note = notStartedWriter(ctx, project, outside);
  for (const c of outside) note(c, "milestone");
}

/** The focused cards, then the fallback cards: one outside the focus starts only when none inside can. */
function withFallback<T extends { readonly id: string }>(
  cards: readonly T[],
  fallback: readonly string[],
): (T | { readonly id: string })[] {
  const inFocus = new Set(cards.map((c) => c.id));
  return [...cards, ...fallback.filter((c) => !inFocus.has(c)).map((id) => ({ id }))];
}

/** What a pass fills, or `null` when it stops before any card: off, no connection, no repo, a launch stop. */
async function fillPlan(
  ctx: SlotCtx,
  project: string,
  stranded = false,
  list: typeof listCards = listCards,
): Promise<Fill | null> {
  const off = !autoSpawnEnabled(ctx, project);
  if (off && !stranded) return null;
  const base = connectionOf(ctx, project);
  if (base === null) return null;
  const repo = ctx.config.projects?.[project]?.repo;
  const { cards, open, focus, fallback } = await listForFill(ctx, project, base, stranded, list);
  if (!cards.ok) {
    // The stale-card rule lists the same cards and records a failed listing.
    if (!stranded) recordError(ctx, project, null, "card", describeCardError(cards.error));
    return null;
  }
  // A ready card that the milestone list leaves out gets one reason, repeated only on a change.
  noteOutside(ctx, project, focus?.outside ?? []);
  // A ready card that gates a started card starts before the stranded cards, so a started card
  // is not left waiting for a Todo card that only this pass can start.
  const blockers = stranded ? await readyBlockers(ctx, open, list) : [];
  const blockerIds = new Set(blockers.map((c) => c.id));
  const listed = stranded
    ? [...blockers, ...strandedOf(ctx, open, cards.value).filter((c) => !blockerIds.has(c.id))]
    : withFallback(cards.value, fallback);
  if (repo === undefined) return null;
  if (launchStopped(ctx, project)) {
    for (const c of listed) recordNotStarted(ctx, project, c.id, "held");
    return null;
  }
  await readBoxes(ctx);
  const parked = new Set(
    listed.filter((c) => isParked(ctx.store, c.id, project, ctx.config)).map((c) => c.id),
  );
  const { members } = await schedulingMembers(
    ctx,
    open,
    listed.filter((c) => !parked.has(c.id)),
  );
  // Parked rows still get their normal skip reason without using a membership read.
  const selected = new Set<string>(members.map((c) => c.id));
  const wanted = listed.filter((c) => parked.has(c.id) || selected.has(c.id)).map((c) => c.id);
  if (off)
    return blockAutoOff(
      ctx,
      project,
      wanted.filter((c) => !blockerIds.has(c)),
      parked,
    );
  return {
    open,
    repo,
    wanted,
    room: workerRoom(ctx, project).room,
    ...(blockerIds.size === 0 ? {} : { readyBlockers: blockerIds }),
  };
}

/** The most refused cards one tick-focus event lists. */
const FOCUS_REFUSED_MAX = 20;

/** The projects whose tick-focus event a pass (its context) has written. */
const focusRecorded = new WeakMap<object, Set<string>>();

/**
 * One event per pass and project with a focus list: the current and next step and the refused
 * ready cards. A pass lists the ready cards more than once; the first listing is the one recorded.
 */
function recordFocus(
  ctx: SlotCtx,
  project: string,
  focus: FocusRead,
  list: readonly string[],
): void {
  const done = focusRecorded.get(ctx) ?? new Set<string>();
  focusRecorded.set(ctx, done);
  if (done.has(project)) return;
  done.add(project);
  // A spent list carries the mark of its spell, so the owner notice tells one spell from the next.
  const spent =
    focus.steps.current === undefined && list.length > 0
      ? { spent_after: spentMark(ctx.store, project, list) }
      : {};
  ctx.store.appendEvent("tick.focus", {
    project,
    list: [...list],
    ...spent,
    ...(focus.steps.current === undefined ? {} : { current: focus.steps.current }),
    ...(focus.steps.next === undefined ? {} : { next: focus.steps.next }),
    refused: focus.refused.slice(0, FOCUS_REFUSED_MAX),
  });
}

/** The rank keys that decided the pick, in order, for the pick record. */
export const pickReason = (open: Pick<OpenConnection, "rankKeys">): string =>
  `rank.keys ${(open.rankKeys ?? DEFAULT_RANK_KEYS).join(",")}`;

/**
 * The claim check of a pick: the card is still open and still in the owner focus. It records
 * the winner and why it won, or why it was dropped.
 */
async function claimable(
  ctx: SlotCtx,
  project: string,
  open: OpenConnection,
  card: string,
): Promise<boolean> {
  const id = cardRefSafe(card);
  if (!id.success || !focusSet(open)) return true;
  // A fresh read, never the cached one: a failed read defers the start to the next pass.
  const read = await readCard(open, id.data);
  if (!read.ok || isClosedState(open, read.value.state)) return false;
  // The blockers are judged as the listing judged them, so a landed blocker counts as done.
  const judged = judgeBlockers(ctx.store, open, [read.value])[0] ?? read.value;
  const refusal = focusRefusal(open, judged, open.focusSteps);
  // A fallback pick of this pass is accepted outside the focus; every other check stays.
  const fallback = refusal !== null && open.focusFallback?.has(read.value.id) === true;
  const left = fallback ? null : refusal;
  const pick = { project, card, path: "scheduler", role_action: "start" };
  const ahead = open.focusSteps !== undefined && isPullAhead(read.value, open.focusSteps);
  ctx.store.appendEvent(
    "tick.pick",
    left === null
      ? {
          ...pick,
          outcome: "start",
          reason: fallback
            ? `focus fallback (${refusal})`
            : ahead && open.focusSteps
              ? pullAheadReason(open.focusSteps)
              : pickReason(open),
        }
      : { ...pick, outcome: "left-focus", reason: left },
  );
  return left === null;
}

/** True when the card's placement is in backoff, or a named host that can never take it stays refused. */
function placementHeld(
  ctx: SlotCtx,
  card: string,
  seen: ReturnType<typeof placementSeen>,
  episode: ReturnType<typeof openEpisode>,
): boolean {
  const fixed = episode !== null && episode.seen === seen && NAMED_HOST_FAULT.test(episode.cause);
  return fixed || backedOff(ctx.store, card, ctx.life.clock.now(), seen);
}

/** The spawn arguments with the selected repositories, or null when the card cannot start now. */
async function candidateArgs(
  ctx: SlotCtx,
  project: string,
  card: string,
  open: OpenConnection,
): Promise<string[] | null> {
  // An unchanged cause is checked again only when its backoff has run out.
  const seen = placementSeen(ctx, card);
  const episode = openEpisode(ctx.store, card);
  // A named host that can never take the card stays refused until the placement inputs change.
  if (placementHeld(ctx, card, seen, episode)) {
    if (episode?.cause.startsWith(NO_FIT_REFUSED) === true)
      await resendNoFit(ctx, project, card, open, episode);
    return null;
  }
  return automaticSpawnArgs(ctx, project, card, open);
}

/** True when a test holds for the card's key or for the id as the tracker gave it. */
const underEither = (key: string, card: string, test: (c: string) => boolean): boolean =>
  test(key) || test(card);

/** Why a listed card does not start now (engineer, park, review, slots, preflight), or `undefined`. */
async function blockOf(
  ctx: SlotCtx,
  project: string,
  plan: Fill,
  card: string,
  reasonOf: (input: NotStartedInput) => NotStartedReason | undefined,
  room: number,
): Promise<NotStartedReason | undefined> {
  const { open } = plan;
  const id = cardRefSafe(card);
  // The store holds a session and a park under the card's key; the tracker gives the bare id.
  const key = keyIn(open, card);
  const hasSession = underEither(key, card, (c) => hasEngineer(ctx, c));
  const parked = underEither(key, card, (c) => isParked(ctx.store, c, project, ctx.config));
  const input: NotStartedInput = {
    hasEngineer: hasSession,
    specPassed:
      hasSession || (!parked && id.success && (await currentSpecPassed(ctx, open, id.data))),
    room,
    blocked: false,
    held: false,
    parked,
  };
  const first = reasonOf(input);
  return withPreflight(ctx, project, plan, card, first, reasonOf, input);
}

/**
 * True when the start path can start the ready card now, if a slot were free: it is a member of
 * the project, has no Engineer, no park, a current spec PASS, a clear pre-launch check and no
 * placement backoff. The wake of a stopped worker asks this; `fillCard` uses the same `blockOf`.
 */
async function canStart(
  ctx: SlotCtx,
  project: string,
  open: OpenConnection,
  repo: string,
  card: string,
): Promise<boolean> {
  const { members } = await schedulingMembers(ctx, open, [{ id: card }]);
  if (members.length === 0) return false;
  const plan: Fill = { open, repo, wanted: [card], room: 1 };
  if ((await blockOf(ctx, project, plan, card, notStartedReason, 1)) !== undefined) return false;
  const id = cardRefSafe(card);
  if (!id.success || (await closedNow(ctx, open, id.data))) return false;
  const seen = placementSeen(ctx, card);
  return !placementHeld(ctx, card, seen, openEpisode(ctx.store, card));
}

/** Decides one candidate card. True when the pass stops filling. */
async function fillCard(
  ctx: SlotCtx,
  project: string,
  plan: Fill,
  i: number,
  note: (card: string, reason: NotStartedReason) => void,
  reasonOf: (input: NotStartedInput) => NotStartedReason | undefined,
  room: number,
  stop: StopGate | undefined,
  exit: FillExit,
): Promise<"stop" | "started" | "next"> {
  const { open, wanted } = plan;
  const card = wanted[i] ?? "";
  const id = cardRefSafe(card);
  const found = await blockOf(ctx, project, plan, card, reasonOf, room);
  const reason = recordedReason(found, room);
  if (reason !== undefined) note(card, reason);
  exit.why = found ?? exit.why;
  if (await actOnReason(ctx, project, open, card, found, room)) {
    // The pass stops here and starts nothing more. With no room, the cards after this one are named too.
    if (room <= 0) for (const rest of wanted.slice(i + 1)) note(rest, "slots");
    return "stop";
  }
  if (found !== undefined) return "next";
  // The list can be older than the card: a card that is in a closed state now gets no spawn.
  if (id.success && (await closedNow(ctx, open, id.data))) {
    exit.why = "closed";
    return "next";
  }
  const started = await spawnOne(ctx, project, plan.repo, card, open, room, stop, plan, exit);
  if (started === "skip") return "next";
  if (started !== "next") exit.why ||= "spawn";
  return started === "next" ? "started" : "stop";
}

/**
 * The store key that holds a card's spec reviews. The store holds the card under its key; the
 * tracker view gives the bare id. A review saved before the keys has the bare id.
 */
export function specKey(
  ctx: Pick<SchedulingContext, "store">,
  open: Pick<OpenConnection, "connection" | "name">,
  card: string,
): string {
  const key = keyIn(open, card);
  return ctx.store.cardState(key) !== null ? key : card;
}

/** The reason of a card that passed every gate, `preflight` when its checks do not clear it. */
async function withPreflight(
  ctx: SlotCtx,
  project: string,
  plan: Fill,
  card: string,
  first: NotStartedReason | undefined,
  reasonOf: (input: NotStartedInput) => NotStartedReason | undefined,
  input: NotStartedInput,
): Promise<NotStartedReason | undefined> {
  const id = cardRefSafe(card);
  if (first !== undefined || !id.success || (await closedNow(ctx, plan.open, id.data)))
    return first;
  const { open, repo } = plan;
  return preflightReason(ctx, project, repo, card, open, id.data, reasonOf, input);
}

/** `preflight` when the checks of the card have not cleared it to start; else `undefined`. */
async function preflightReason(
  ctx: SlotCtx,
  project: string,
  repo: string,
  card: string,
  open: OpenConnection,
  id: string,
  reasonOf: (input: NotStartedInput) => NotStartedReason | undefined,
  input: NotStartedInput,
): Promise<NotStartedReason | undefined> {
  const read = await schedulingCard(ctx, open, id);
  if (!read.ok) return undefined;
  const description = read.value.description ?? "";
  // The result of a check belongs to one text: that text needs its own spec PASS first.
  const lines = runCommands(draftRecords(description));
  if (lines.length > 0 && !ctx.store.specPassed(specKey(ctx, open, card)))
    return reasonOf({ ...input, specPassed: false });
  // The incident of a red main already ran the checks twice on the red commit, and the checkout
  // of HQ can be older than that commit: the repair card starts with no preflight run.
  if (open.repairCards?.has(card) === true || open.repairCards?.has(id) === true) return undefined;
  const limit = ctx.config.hq_verifier_slots ?? 1;
  const busy = ctx.store
    .runningSessions()
    .filter((r) => r.verifier === true && r.machine === HQ_MACHINE && r.status !== "gone").length;
  const clear = await preflightAdmits(
    ctx,
    project,
    repo,
    card,
    description,
    limit,
    busy,
    undefined,
    {
      kit: kitOf(ctx.config, project),
      specKey: specKey(ctx, open, card),
      ...preflightSandbox(ctx.config),
    },
  );
  return clear ? undefined : reasonOf({ ...input, preflight: true });
}

/** True when a landed card of the project waits for an HQ verifier that has not started. */
function landedWaits(ctx: SlotCtx, project: string): boolean {
  const connection = ctx.config.projects?.[project]?.connection;
  if (connection === undefined) return false;
  const running = new Set(
    ctx.store
      .runningSessions()
      .filter((r) => r.verifier === true && r.status !== "gone")
      .map((r) => r.card_id),
  );
  return pendingCards(ctx, connection).some((c) => awaitsVerifier(ctx.store, c) && !running.has(c));
}

/**
 * With `tick.preflight_all_paths`, looks at every Todo card of the project that has a spec PASS
 * or holds no runnable check, so each gets a result whether or not a slot is free and whether or
 * not automatic start is on. No check starts while a landed card waits for an HQ verifier.
 */
export async function checkTodoCards(
  ctx: SlotCtx,
  project: string,
  list: typeof listCards = listCards,
): Promise<void> {
  if (!preflightAllPaths(ctx.config, project)) return;
  // A met need of a kit enters the kit on every pass, whether or not a card needs a check.
  await grantMetKitNeeds(ctx);
  if (landedWaits(ctx, project)) return;
  const open = connectionOf(ctx, project);
  const repo = ctx.config.projects?.[project]?.repo;
  if (open === null || repo === undefined) return;
  const cards = await list({ store: ctx.store, clock: ctx.life.clock }, open, true);
  if (!cards.ok) return;
  const input: NotStartedInput = {
    hasEngineer: false,
    specPassed: true,
    room: 1,
    blocked: false,
    held: false,
  };
  for (const c of cards.value) {
    if (budgetEnded(ctx)) return;
    const id = cardRefSafe(c.id);
    if (!id.success || hasEngineer(ctx, c.id) || isParked(ctx.store, c.id, project, ctx.config))
      continue;
    await preflightReason(ctx, project, repo, c.id, open, id.data, notStartedReason, input);
  }
}

async function closedNow(ctx: SlotCtx, open: OpenConnection, id: string): Promise<boolean> {
  const read = await schedulingCard(ctx, open, id);
  return read.ok && isClosedState(open, read.value.state);
}

/**
 * The pass stopped: each later started issue with no step yet gets one blocker with the evidence
 * of the gate that stopped it, or a plain note when no gate named itself.
 */
function blockRest(ctx: SlotCtx, project: string, stop: StopGate, rest: readonly string[]): void {
  const evidence = stop.why ?? STOPPED_EVIDENCE;
  for (const c of rest)
    if (
      !isParked(ctx.store, c, project, ctx.config) &&
      !ctx.store.eventExists("tick.blocker", { card: c })
    )
      recordBlocker(ctx, project, c, `tl:${project}`, evidence);
}

/** Where a fill pass says why a card did not start: the first early exit sets `why`. */
export type FillExit = { why: string };

export const fillStranded = (
  ctx: SlotCtx,
  project: string,
  list: typeof listCards = listCards,
): Promise<number> => fillSlots(ctx, project, notStartedReason, undefined, true, list);

export async function fillSlots(
  ctx: SlotCtx,
  project: string,
  reasonOf: (input: NotStartedInput) => NotStartedReason | undefined = notStartedReason,
  /** The card the shared ranking selected: the only one this pass may start. */
  winner?: string,
  stranded = false,
  list: typeof listCards = listCards,
  exit: FillExit = { why: "" },
  /** Ranked winners that did not start in this pass: the plain fill goes on with the other cards. */
  held: ReadonlySet<string> = new Set(),
): Promise<number> {
  await collectStarts(ctx, project);
  const found = await fillPlan(ctx, project, stranded, list);
  if (found === null) {
    exit.why = "no-plan";
    return 0;
  }
  const plan = {
    ...found,
    wanted: found.wanted.filter((c) => (winner === undefined ? !held.has(c) : c === winner)),
  };
  const readyNote = notStartedWriter(ctx, project, plan.wanted);
  const strandedNote = strandedBlocker(ctx, project);
  // A stranded card gets a `tick.blocker`; a ready blocker gets the writer of a ready card.
  const note = stranded
    ? (card: string, reason: NotStartedReason) =>
        (plan.readyBlockers?.has(card) === true ? readyNote : strandedNote)(card, reason)
    : readyNote;
  // Each start takes one slot of the room read at the start: the pass fills every free slot.
  let room = plan.room;
  let started = 0;
  if (plan.wanted.length === 0) exit.why = "not-listed";
  // For started issues: the gate that stops the pass, written by the step that meets it.
  const stop: StopGate | undefined = stranded ? {} : undefined;
  for (let i = 0; i < plan.wanted.length; i++) {
    if (budgetEnded(ctx)) {
      exit.why = "budget-ended";
      return started;
    }
    const result = await fillCard(ctx, project, plan, i, note, reasonOf, room, stop, exit);
    if (result === "stop") {
      if (stop !== undefined)
        blockRest(
          ctx,
          project,
          stop,
          plan.wanted.slice(i + 1).filter((c) => plan.readyBlockers?.has(c) !== true),
        );
      return started;
    }
    if (result === "started") {
      room--;
      started++;
    }
  }
  return started;
}

/**
 * With a ready card waiting, no room, and a stopped worker that takes Engineers, starts exactly one
 * such worker through `ensure`. With `waiting` set, a ranked resume or a slot wait stands for the ready
 * card and no ready card is needed. The next pass counts it as running and spawns on it. It starts none
 * for a parked card, a card with an Engineer or a card that waits on another card (the ready list
 * leaves out the last), and none while a start or a stop of any worker is in flight.
 */
export async function startStoppedWorker(
  ctx: SlotCtx,
  project: string,
  list: typeof listCards = listCards,
  waiting = false,
): Promise<void> {
  const ensure = ctx.life.ensure;
  const machines = ctx.config.machines;
  if (ensure === undefined || machines === undefined || launchStopped(ctx, project)) return;
  await readBoxes(ctx);
  if (workerRoom(ctx, project).room > 0) return;
  const stopped = Object.entries(machines).filter(
    ([alias, m]) =>
      alias !== HQ_MACHINE &&
      m.provider !== undefined &&
      takesEngineers(alias, m, machines) &&
      ctx.store.getMachinePower(alias)?.state === "stopped" &&
      projectRepositories(ctx.config, project).some(
        (repo) =>
          placeEngineer({
            machines: { [alias]: m },
            project: repo.key ?? project,
            running: [],
            reachable: new Set([alias]),
            maxEngineers: ctx.config.maxEngineers,
            unhealthy: unhealthyOf(ctx.store, machines),
          }).ok,
      ),
  );
  const [first] = stopped;
  if (first === undefined) return;
  // A worker that is starting holds a spawn intent; one that is stopping holds the `stopping` state.
  const moving = Object.keys(machines).some(
    (alias) =>
      alias !== HQ_MACHINE &&
      (ctx.store.activeSpawnIntents(alias).length > 0 ||
        ctx.store.getMachinePower(alias)?.state === "stopping"),
  );
  if (moving) return;
  // A ranked resume or a slot wait is work that needs the slot, as a ready card does.
  if (!waiting && !(await cardWaits(ctx, project, list))) return;
  const started = await ensure(first[0]);
  if (!started.ok) recordError(ctx, project, null, "card", started.error);
  else ctx.store.appendEvent("machine.woken", { machine: first[0], project });
}

/** True when a ready card, or a started card with no Engineer, waits that the start path can start. */
async function cardWaits(ctx: SlotCtx, project: string, list: typeof listCards): Promise<boolean> {
  const open = connectionOf(ctx, project);
  if (open === null) return false;
  const cards = await list({ store: ctx.store, clock: ctx.life.clock }, open, true);
  if (!cards.ok) return false;
  return (
    (await anyCanStart(ctx, project, open, cards.value)) ||
    (await strandedCanStart(ctx, project, open, list))
  );
}

/**
 * True when the start path can start a started card that has no Engineer: the same `canStart` gates
 * as a ready card, and the focus claim check of the start. A started card is not in the ready list.
 */
async function strandedCanStart(
  ctx: SlotCtx,
  project: string,
  open: OpenConnection,
  list: typeof listCards,
): Promise<boolean> {
  const all = await list({ store: ctx.store, clock: ctx.life.clock }, open, false);
  if (!all.ok) return false;
  const repo = ctx.config.projects?.[project]?.repo;
  if (repo === undefined) return false;
  try {
    for (const c of strandedOf(ctx, open, all.value))
      if (
        (await canStart(ctx, project, open, repo, c.id)) &&
        (await claimable(ctx, project, open, c.id))
      )
        return true;
  } catch (error) {
    if (!(error instanceof TickDeferred)) throw error;
  }
  return false;
}

/** True when the start path can start one of the listed cards. A deferred read counts as none. */
async function anyCanStart(
  ctx: SlotCtx,
  project: string,
  open: OpenConnection,
  cards: readonly { readonly id: string }[],
): Promise<boolean> {
  const repo = ctx.config.projects?.[project]?.repo;
  if (repo === undefined) return false;
  try {
    for (const c of cards) if (await canStart(ctx, project, open, repo, c.id)) return true;
  } catch (error) {
    if (!(error instanceof TickDeferred)) throw error;
  }
  return false;
}

/** The free slots of one worker: the Engineer room, cut to the ledger room; none when a tick pass has no count. */
function openOf(own: number, box: { n: number; cap: number } | null | undefined, tick: boolean) {
  if (box) return Math.min(own, Math.max(0, box.cap - box.n));
  return tick ? 0 : own;
}

/** The Engineer room of the main machine on a standalone install, within the Engineer caps. */
function mainRoom(
  ctx: SlotCtx,
  project: string,
): { readonly room: number; readonly free: readonly string[] } {
  const running = ctx.store
    .runningSessions()
    .filter((r) => r.role === "engineer" && r.status !== "gone" && !isHqVerifier(r));
  const caps = [
    standaloneSlots(ctx.config, ctx.store, ctx.machineSize),
    ctx.config.maxEngineers,
    ctx.config.projects?.[project]?.max_engineers,
  ];
  const room = Math.max(0, Math.min(...caps.filter((c) => c !== undefined)) - running.length);
  return { room, free: room > 0 ? [HQ_MACHINE] : [] };
}

/**
 * How many Engineers the worker machines can take now, and the aliases that have a free slot. HQ never counts, and a worker that
 * is stopped or stopping is not a place. Each worker is taken to answer.
 */
export function workerRoom(
  ctx: SlotCtx,
  project: string,
): { readonly room: number; readonly free: readonly string[] } {
  const none = { room: 0, free: [] };
  const all = ctx.config.machines;
  if (all === undefined)
    return standaloneInstall(ctx.config) && startWithoutTl(ctx.config, project)
      ? mainRoom(ctx, project)
      : none;
  // A worker that is not `ok` in the health state has no free slot: it counts no room.
  const unhealthy = unhealthyOf(ctx.store, all);
  const workers = Object.fromEntries(
    Object.entries(all).filter(
      ([alias, machine]) =>
        alias !== HQ_MACHINE &&
        takesEngineers(alias, machine) &&
        !unhealthy.has(alias) &&
        (ctx.store.getMachinePower(alias)?.state ?? "running") === "running",
    ),
  );
  const running = ctx.store
    .runningSessions()
    .filter((r) => r.role === "engineer" && !isHqVerifier(r));
  const reachable = new Set(Object.keys(workers));
  const maxEngineers = ctx.config.maxEngineers;
  const fits = projectRepositories(ctx.config, project).some(
    (repo) =>
      placeEngineer({
        machines: workers,
        project: repo.key ?? project,
        running,
        reachable,
        maxEngineers,
      }).ok,
  );
  if (!fits) return none;
  const boxOf = ctx.boxCounts ?? new Map<string, { n: number; cap: number } | null>();
  let room = 0;
  const free: string[] = [];
  for (const [alias, m] of Object.entries(workers)) {
    const own = Math.max(0, m.slots - running.filter((r) => r.machine === alias).length);
    const box = boxOf.get(alias);
    // The worker's ledger counts external sessions too, so spawn there is refused at the same count.
    // In a tick pass, a worker whose count was not read is unknown and claims no slot.
    const open = openOf(own, box, ctx.boxCounts !== undefined);
    room += open;
    if (open > 0) free.push(alias);
  }
  const underCap =
    maxEngineers === undefined
      ? room
      : Math.max(0, maxEngineers - running.filter((r) => r.status !== "gone").length);
  const projectCap = ctx.config.projects?.[project]?.max_engineers;
  const underProject =
    projectCap === undefined
      ? room
      : Math.max(0, projectCap - running.filter((r) => r.project === project).length);
  return { room: Math.min(room, underCap, underProject), free: free.sort() };
}

/** A point-in-time check only. Final admission serialization belongs to the next stage. */
export async function liveTl(ctx: SlotCtx, project: string): Promise<AutomaticAttempt | null> {
  const row = ctx.store.newestSessionNamed(`tl:${project}`);
  if (
    row === null ||
    row.name !== `tl:${project}` ||
    row.role !== "tl" ||
    row.project !== project ||
    row.stopping_since !== null ||
    (row.status !== "running" && row.status !== "waiting-in-hook")
  )
    return null;
  const runner = row.machine === HQ_MACHINE ? ctx.life.runner : ctx.life.runnerFor?.(row.machine);
  if (!runner?.probeLive) return null;
  const ref = probeRefOf(row, ctx.store);
  if (ref.attemptHash === undefined) return null;
  const calls = ctx.calls ?? new TickCalls(ctx.life.clock, { limits: tickLimits(ctx.config) });
  try {
    const result = await calls.call(
      `strict TL probe ${project}`,
      () => {
        const scope = currentCallScope();
        return runner.probeLive
          ? runner.probeLive(ref, {
              timeoutMs: Math.min(5_000, scope?.limitMs ?? 5_000),
              ...(scope ? { signal: scope.signal } : {}),
            })
          : Promise.resolve(null);
      },
      5_000,
    );
    if (!result?.ok || result.value !== true) return null;
    const fresh = ctx.store.newestSessionNamed(`tl:${project}`);
    const same =
      fresh !== null &&
      fresh.session_id === row.session_id &&
      fresh.role === row.role &&
      fresh.project === project &&
      fresh.machine === row.machine &&
      fresh.stopping_since === null &&
      (fresh.status === "running" || fresh.status === "waiting-in-hook") &&
      fresh.runtime === row.runtime &&
      fresh.handle === row.handle &&
      (fresh.resumed_at ?? fresh.started_at) === ref.startedAtMs &&
      ctx.store.sessionSecretHash(fresh.session_id) === ref.attemptHash;
    return same
      ? {
          sessionId: row.session_id,
          machine: row.machine,
          runtime: row.runtime,
          handle: row.handle,
          startedAtMs: row.resumed_at ?? row.started_at,
          attemptHash: ref.attemptHash,
        }
      : null;
  } catch {
    return null;
  }
}

function launchHasNoRoom(stderr: string): boolean {
  return REFUSED.some((prefix) => stderr.startsWith(prefix)) || boxFullStderr(stderr);
}

/**
 * The keys of the card's `Repo:` lines, from the tracker; HQ's saved text when the tracker does
 * not reply, as `devd spawn` reads them, so the spawn accepts the flags the tick gives it.
 */
async function cardRepoLines(ctx: SlotCtx, open: OpenConnection, card: string): Promise<string[]> {
  const saved = () =>
    repoLines(
      (ctx.store.latestCardText(keyIn(open, card)) ?? ctx.store.latestCardText(card))
        ?.description ?? "",
    );
  const id = cardRefSafe(card);
  if (!id.success) return saved();
  const read = await readCard(open, id.data);
  return read.ok ? repoLines(read.value.description) : saved();
}

/**
 * The newest Engineer session and the stored repositories of a card. The store holds the card
 * under its key and the tracker gives the bare id, which a record from before the keys has.
 */
function storedOf(ctx: SlotCtx, open: OpenConnection, card: string, verifier: boolean) {
  const key = keyIn(open, card);
  const selected =
    ctx.store.newestEngineerSession(key, verifier) ??
    ctx.store.newestEngineerSession(card, verifier);
  const keyed = ctx.store.cardRepos(key);
  return { selected, storedRepos: keyed.length > 0 ? keyed : ctx.store.cardRepos(card) };
}

/** On a standalone install the main machine is the only place there is. */
const placementArgs = (ctx: SlotCtx, placement: "fleet" | "local"): string[] =>
  placement === "local" || standaloneInstall(ctx.config) ? ["--machine", "hq"] : ["--no-hq"];

export async function automaticSpawnArgs(
  ctx: SlotCtx,
  project: string,
  card: string,
  open: OpenConnection,
  verifier?: { readonly repo: string; readonly landing: NewestLanding | null },
  placement: "fleet" | "local" = "fleet",
): Promise<string[] | null> {
  const named = ctx.config.projects?.[project]?.repos;
  const argv = ["spawn", "engineer", "--card", card, "--project", project];
  argv.push(...placementArgs(ctx, placement));
  if (named === undefined) return argv;
  const recorded = landedVerifierRepoKeys(ctx.config, project, verifier?.landing ?? null);
  if (!recorded.ok) {
    await tellFailure(ctx, project, card, "repository-selection", recorded.error);
    return null;
  }
  const verifierRepo = verifier?.repo;
  const { selected, storedRepos } = storedOf(ctx, open, card, verifierRepo !== undefined);
  const prior =
    verifierRepo === undefined
      ? selected?.project === project
        ? selected.repo_key
        : undefined
      : repositoryKeyForPath(ctx.config, project, verifierRepo);
  const sources = {
    stored: recorded.value ?? storedRepos,
    flags: [],
    prior,
    lines: recorded.value === undefined ? await cardRepoLines(ctx, open, card) : [],
  };
  const repos = resolveCardRepos(ctx.config, project, sources);
  if (!repos.ok) {
    const refusal = `select a repository explicitly with devd spawn engineer --card ${card} --project ${project} --repo <name>`;
    await tellFailure(ctx, project, card, "repository-selection", refusal);
    return null;
  }
  if (verifierRepo !== undefined && repos.value[0]?.path !== verifierRepo) return null;
  for (const repo of repos.value) if (repo.key !== undefined) argv.push("--repo", repo.key);
  return argv;
}

/** The admission probe failed: a started issue still gets the blocker that says why. */
function noLiveTl(ctx: SlotCtx, project: string, card: string, stop?: StopGate): "stop" {
  if (stop !== undefined) {
    recordBlocker(ctx, project, card, `tl:${project}`, NO_LIVE_TL_EVIDENCE);
    stop.why = NO_LIVE_TL_EVIDENCE;
  }
  return "stop";
}

/** The key of a tracker id in the project's workspace; an id with no workspace stays as it is. */
function projectKey(ctx: SlotCtx, project: string, card: string): string {
  const namespace = projectNamespace(ctx.config, project);
  return namespace === undefined || !LinearId.safeParse(card).success
    ? card
    : cardKey(namespace, card);
}

/** One `tick.engineer-start` per start the tick makes, so a person can read why it started. */
function recordEngineerStart(ctx: SlotCtx, project: string, card: string): void {
  try {
    const key = projectKey(ctx, project, card);
    const session = ctx.store.newestEngineerSession(key, false);
    if (session === undefined || session === null) return;
    const tier = ctx.store
      .eventsOfKind("engineer.tier")
      .findLast((e) => e.data.session === session.session_id);
    ctx.store.appendEvent("tick.engineer-start", {
      project,
      card: key,
      session: session.session_id,
      tier: tier?.data.tier ?? null,
      suggested: tier?.data.suggested ?? null,
      rule: "scheduler",
    });
  } catch (e) {
    recordError(ctx, project, card, "record", e);
  }
}

/** Counts a started Engineer in its machine's box for the rest of this pass; returns the machine. */
function countSpawn(ctx: SlotCtx, card: string): string {
  const machine =
    ctx.store.listSessions().findLast((r) => r.name === engineerName(storedKey(card)))?.machine ??
    "a worker";
  const counted = ctx.boxCounts?.get(machine);
  if (counted) ctx.boxCounts?.set(machine, { n: counted.n + 1, cap: counted.cap });
  return machine;
}

/** Starts one card's Engineer: go on to the next card, or stop filling this project. */
async function spawnOne(
  ctx: SlotCtx,
  project: string,
  repo: string,
  card: string,
  open: OpenConnection,
  room: number,
  stop: StopGate | undefined,
  fill: object | undefined,
  exit: FillExit,
): Promise<"next" | "stop" | "skip"> {
  // With `start_without_tl` the start needs no lead: the same gates run, minus the lead probe.
  const attempt = startWithoutTl(ctx.config, project) ? null : await liveTl(ctx, project);
  if (attempt === null && !startWithoutTl(ctx.config, project)) {
    exit.why = "live-tl";
    return noLiveTl(ctx, project, card, stop);
  }
  const candidate = await candidateArgs(ctx, project, card, open);
  if (candidate === null) {
    exit.why = "placement";
    return "skip";
  }
  // Every machine holds back new work: the card waits for a later pass, with no message.
  const mayStart = gateJob(ctx, {
    kind: "engineer",
    card,
    machines: startMachines(ctx, project, card, repoKeysOf(candidate)),
  });
  if (!mayStart) {
    exit.why = "gate";
    return "stop";
  }
  if (!(await claimable(ctx, project, open, card))) {
    exit.why = "focus";
    return "skip";
  }
  const argv = [...candidate];
  let res: Awaited<ReturnType<TickCtx["seams"]["spawn"]>>;
  try {
    res = await ctx.unlocked(() =>
      inAutomaticFill(
        { project, attempt, remainingMs: () => ctx.calls?.remainingMs() ?? 5_000 },
        () => ctx.seams.spawn(argv, repo),
      ),
    );
  } catch (e) {
    if (e instanceof TickCallError && e.deferral) {
      // The pass ran out of budget: the spawn waits for the next pass and failed nothing.
      recordError(ctx, project, card, "spawn", e);
      await reportDeferral(ctx, project, card, "spawn", e.message, ctx.life.clock.now());
      return "stop";
    }
    await spawnFailed(ctx, project, card, messageOf(e));
    return "stop";
  }
  if (ctx.lockLost !== null) {
    await spawnFailed(ctx, project, card, ctx.lockLost);
    return "stop";
  }
  if (heldStart(ctx, project, card, res)) return "skip";
  await recordStartAttempt(ctx, project, card, res);
  if (res.exitCode === 0) {
    await startedOk(ctx, project, card);
    return "next";
  }
  const waited = waitForSlot(ctx, project, card, res.stderr, room);
  if (waited !== null) return waited;
  if (launchHasNoRoom(res.stderr)) {
    await noteSpawnDeferral(ctx, project, card, res.stderr);
    return "stop";
  }
  return refusedLaunch(ctx, project, open, card, res, argv, fill);
}

/** The notes of an Engineer start that worked: the cause clears, the act, the launch and the TL's line. */
async function startedOk(ctx: SlotCtx, project: string, card: string): Promise<void> {
  clearCause(ctx.store, card);
  recordAct(ctx, project, { key: `spawn:${card}`, card, session: null, action: "spawn" });
  await recordLaunch(ctx, project, card, true, "");
  const machine = countSpawn(ctx, card);
  recordEngineerStart(ctx, project, card);
  await tellTl(
    ctx,
    project,
    card,
    `devd tick: started ${engineerName(storedKey(card))} on ${machine}; no reply needed`,
    "engineer-started",
  );
}

/**
 * Reads the Engineer starts of this project that ran as their own unit while an earlier pass had no
 * time to wait. A result with exit 0 is a start that worked now; another exit is a refusal handled
 * as the pass handles it; a unit gone with no result is a failed start, and the card is tried again
 * (the pending row of the start is retired by its receipt check). Each result is read once.
 */
async function collectStarts(ctx: SlotCtx, project: string): Promise<void> {
  const own = ctx.seams.startUnits;
  if (!startUnitsReady(own)) return;
  for (const { claim } of listStarts(own, ctx.life.clock.now())) {
    if (claim.role !== "engineer" || claim.verifier || claim.project !== project) continue;
    const key = startKeyOf(["spawn", claim.role, "--card", claim.card, "--project", claim.project]);
    if (key === null) continue;
    const got = startState(own, key, ctx.life.clock.now());
    if ("result" in got) {
      dropStart(own, key);
      const { exitCode, stdout, stderr } = got.result;
      await startCollected(ctx, project, claim.card, {
        exitCode: exitCode ?? 1,
        stdout,
        stderr:
          exitCode === null ? `start unit ${claim.unit} left no exit code\n${stderr}` : stderr,
      });
    } else if ("unit" in got) {
      await startCollected(ctx, project, claim.card, {
        exitCode: 1,
        stdout: "",
        stderr: `start unit ${got.unit} ended with no result\n`,
      });
    }
  }
}

/** One finished start that an earlier pass left: the same notes as a start made in this pass. */
async function startCollected(
  ctx: SlotCtx,
  project: string,
  card: string,
  res: { readonly exitCode: number; readonly stdout: string; readonly stderr: string },
): Promise<void> {
  if (heldStart(ctx, project, card, res)) return;
  await recordStartAttempt(ctx, project, card, res);
  if (res.exitCode === 0) return startedOk(ctx, project, card);
  if (waitForSlot(ctx, project, card, res.stderr, 0) !== null) return;
  if (launchHasNoRoom(res.stderr)) return noteSpawnDeferral(ctx, project, card, res.stderr);
  const line = res.stderr.split("\n")[0]?.trim() ?? "";
  await spawnFailed(ctx, project, card, line === "" ? `spawn exited ${res.exitCode}` : line);
}

/**
 * True for a start that a held provider refused. That is a wait: it makes no start attempt, no
 * failed launch, no backoff and no message; one `tick.start-skipped` says why the card did not start.
 */
function heldStart(
  ctx: SlotCtx,
  project: string,
  card: string,
  res: { readonly stderr: string; readonly exitCode: number | null },
): boolean {
  if (res.exitCode === 0 || !isHeldRefusal(res.stderr.split("\n")[0] ?? "")) return false;
  try {
    ctx.store.appendEvent("tick.start-skipped", {
      project,
      rule: "fillSlots",
      reason: "provider-held",
      card,
    });
  } catch (e) {
    recordError(ctx, project, card, "record", e);
  }
  return true;
}

/**
 * A refusal that is a wait: every machine is full or loaded (the card waits for a slot, no
 * blocker, no tell), or this card alone has no machine (its proof host takes no Engineers, so the
 * cards after it can still start). Null when the refusal is neither.
 */
function waitForSlot(
  ctx: SlotCtx,
  project: string,
  card: string,
  stderr: string,
  room: number,
): "skip" | "stop" | null {
  const line = stderr.split("\n")[0]?.trim() ?? "";
  if (isCapacityWait(line, unhealthyOf(ctx.store, ctx.config.machines))) {
    recordSkip(ctx, project, card, line);
    return room > 0 ? "skip" : "stop";
  }
  if (!stderr.startsWith(NO_FREE_MACHINE) || room <= 0) return null;
  recordSkip(ctx, project, card, line);
  return "skip";
}

/** A refusal for lack of room: one `tick.deferral` note, and the TL hears once if it lasts. */
async function noteSpawnDeferral(
  ctx: SlotCtx,
  project: string,
  card: string,
  stderr: string,
): Promise<void> {
  const line = stderr.split("\n")[0]?.trim() ?? "";
  try {
    ctx.store.appendEvent("tick.deferral", { project, card, stage: "spawn", error: line });
  } catch {
    // A note that cannot be written is only a missing note.
  }
  await reportDeferral(ctx, project, card, "spawn", line, ctx.life.clock.now());
}

/**
 * The ledger row of one attempted start: the card, the first line of the refusal (empty when it
 * started) and whether it started. A refusal also feeds the card's backoff for an unchanged cause.
 */
async function recordStartAttempt(
  ctx: SlotCtx,
  project: string,
  card: string,
  res: { readonly stderr: string; readonly exitCode: number | null },
): Promise<void> {
  const line = res.stderr.split("\n")[0]?.trim() ?? "";
  const cause =
    res.exitCode !== 0 && ENVIRONMENT_REFUSALS.some((p) => line.startsWith(p)) ? line : "";
  try {
    ctx.store.appendEvent("tick.start-attempt", {
      project,
      card,
      ok: res.exitCode === 0,
      cause: line,
    });
    if (cause !== "")
      recordCheck(ctx.store, card, cause, ctx.life.clock.now(), placementSeen(ctx, card));
  } catch (e) {
    recordError(ctx, project, card, "record", e);
    return;
  }
  // The no-fit and refused-card paths report on their own; this one has no other report.
  if (
    line.startsWith(NO_FREE_MACHINE) &&
    !isCapacityWait(line, unhealthyOf(ctx.store, ctx.config.machines))
  )
    await tellFailure(ctx, project, card, episodeCode(ctx, card, "no-free-machine"), line);
}

/** Records a `tick.skip`: a full fleet is a normal wait, no error and no count toward the error limit. */
function recordSkip(ctx: SlotCtx, project: string, card: string, reason: string): void {
  try {
    ctx.store.appendEvent("tick.skip", { project, card, stage: "spawn", reason });
  } catch (e) {
    recordError(ctx, project, card, "record", e);
  }
}

/** The refusal of a spawn that is not a lack of room: a card that waits is skipped, else it fails. */
async function refusedLaunch(
  ctx: SlotCtx,
  project: string,
  open: OpenConnection,
  card: string,
  res: { readonly stderr: string; readonly exitCode: number | null },
  argv: readonly string[],
  fill?: object,
): Promise<"stop" | "skip"> {
  const first = res.stderr.split("\n")[0]?.trim() ?? "";
  if (res.stderr.startsWith(NO_FIT_REFUSED)) return waitForFit(ctx, project, card, first, argv);
  // The spawn names the card by its key.
  const named = [card, keyIn(open, card)];
  if (named.some((c) => res.stderr.startsWith(`devd spawn: refused: card ${c} `))) {
    await skipCard(ctx, project, open, card, first);
    return "skip";
  }
  const line = first === "" ? `spawn exited ${res.exitCode}` : first;
  // The launch-failure count is per fill: later refusals of the same fill are only noted.
  if (fill === undefined || !failedLaunchFill.has(fill)) {
    if (fill !== undefined) failedLaunchFill.add(fill);
    await spawnFailed(ctx, project, card, line);
  }
  // One refused card never ends the pass: the next candidate, of this project or another, goes on.
  noteRefused(ctx, project, card, line);
  return "skip";
}

/** The fills (one plan each) that already counted a failed launch. */
const failedLaunchFill = new WeakSet<object>();

/** One `tick.not-started` with the refusal text, unless the newest one of the card says the same. */
function noteRefused(ctx: SlotCtx, project: string, card: string, reason: string): void {
  try {
    if (ctx.store.latestNotStarted(project, [card]).get(card)?.reason === reason) return;
    ctx.store.appendEvent("tick.not-started", { project, card, reason });
  } catch (e) {
    recordError(ctx, project, card, "record", e);
  }
}

/** The failure code of a refusal: it names the open episode, so one episode gives one report. */
const episodeCode = (ctx: SlotCtx, card: string, code: string): string =>
  `${code}:${openEpisode(ctx.store, card)?.id ?? 0}`;

/** No machine has what the card names: it waits, and the TL hears of it once. */
export async function waitForFit(
  ctx: SlotCtx,
  project: string,
  card: string,
  line: string,
  argv: readonly string[],
): Promise<"skip"> {
  await tellFailure(
    ctx,
    project,
    card,
    episodeCode(ctx, card, "no-fit"),
    withHostAdvice(ctx, argv, line),
  );
  return "skip";
}

/** Sends a no-fit report again when its send failed; the spawn is not tried for it. */
async function resendNoFit(
  ctx: SlotCtx,
  project: string,
  card: string,
  open: OpenConnection,
  episode: Episode,
): Promise<void> {
  if (ctx.store.hasTickAct(`fail:${card}:no-fit:${episode.id}`)) return;
  const argv = await automaticSpawnArgs(ctx, project, card, open);
  if (argv !== null) await waitForFit(ctx, project, card, episode.cause, argv);
}

/** The faults of a machine that the card names and that can never take it, as the spawn words them. */
export const NAMED_HOST_FAULT =
  /^devd spawn: refused no-fit: ([^\s:]+): (takes no Engineers|no clone of )/;

/**
 * The refusal line, with the hosts the card author can name instead when the card names a
 * machine that takes no Engineers or holds no clone of the repository.
 */
function withHostAdvice(ctx: SlotCtx, argv: readonly string[], line: string): string {
  const bad = NAMED_HOST_FAULT.exec(line)?.[1];
  if (bad === undefined) return line;
  const machines = ctx.config.machines ?? {};
  // The repositories the spawn is asked for: every one needs a clone on the machine.
  const keys = argv.flatMap((a, i) => (argv[i - 1] === "--repo" ? [a] : []));
  const project = argv[argv.indexOf("--project") + 1] ?? "";
  const needed = keys.length > 0 ? keys : [project];
  const instead = Object.entries(machines)
    .filter(
      ([alias, m]) =>
        alias !== bad &&
        takesEngineers(alias, m, machines) &&
        (alias === HQ_MACHINE || needed.every((k) => (m.repos?.[k]?.length ?? 0) > 0)),
    )
    .map(([alias]) => alias);
  return `${line}. The card names ${bad} as a host; change the host to one of: ${instead.join(", ") || "none"}`;
}

/** Records a failed spawn and tells the TL once. */
async function spawnFailed(
  ctx: SlotCtx,
  project: string,
  card: string,
  error: string,
): Promise<void> {
  recordError(ctx, project, card, "spawn", error);
  await tellFailure(ctx, project, card, "spawn", error);
  await recordLaunch(ctx, project, card, false, error);
}

/**
 * Comments a card's refusal once and tells the TL once (not for a card that waits for a
 * base). Each has its own key, so a comment that is done never blocks a tell that is not.
 */
async function skipCard(
  ctx: SlotCtx,
  project: string,
  open: OpenConnection,
  card: string,
  line: string,
): Promise<void> {
  const why = line.replace(/^devd spawn: refused: /, "");
  await commentRefusal(ctx, project, open, card, line, why);
  if (!WAITS.test(line))
    await tellFailure(ctx, project, card, episodeCode(ctx, card, "refused"), why);
}

/** The same reason on the same card is never commented twice. */
async function commentRefusal(
  ctx: SlotCtx,
  project: string,
  open: OpenConnection,
  card: string,
  line: string,
  why: string,
): Promise<void> {
  const key = `skip:${card}:${line}`;
  if (ctx.store.eventsWithKey("tick.act", key).length > 0) return;
  const id = cardRefSafe(card);
  if (!id.success) return;
  const outside = await writeRefusal(ctx.store, open, id.data, { started: true });
  if (outside !== null) {
    recordError(ctx, project, card, "card", describeCardError(outside));
    return;
  }
  const sent = await commentCard(open, id.data, `not started: ${why}`);
  if (!sent.ok) {
    recordError(ctx, project, card, "card", describeCardError(sent.error));
    return;
  }
  recordAct(ctx, project, { key, card, session: null, action: "skip" });
}

/** A landing this old (ms) is flagged: past the grace time, and no older than the cutoff. */
const flaggable = (age: number, maxAgeMs: number): boolean =>
  age > CLOSEOUT_GRACE_MS && age <= maxAgeMs;

/**
 * The landing and closeout events of each card for one connection: its own and those with no
 * connection, in the order of each card's first such event.
 */
export function closeoutsOf(
  byCard: CloseoutsState,
  connection: string,
): (Pick<CloseoutEntry, "first" | "landed" | "closeout"> & { card: string })[] {
  const out: (Pick<CloseoutEntry, "first" | "landed" | "closeout"> & { card: string })[] = [];
  for (const [card, of] of byCard) {
    const entries = [of.get(connection), of.get(null)].filter((x) => x !== undefined);
    if (entries.length === 0) continue;
    let landed: CloseoutEntry["landed"];
    let closeout: number | undefined;
    for (const x of entries) {
      if (x.landed !== undefined && (landed === undefined || x.landed.id > landed.id))
        landed = x.landed;
      if (x.closeout !== undefined && (closeout === undefined || x.closeout > closeout))
        closeout = x.closeout;
    }
    out.push({ card, first: Math.min(...entries.map((x) => x.first)), landed, closeout });
  }
  return out.sort((a, b) => a.first - b.first);
}

/** What each pass has learned of its cards: the tracker's answer, kept for the rest of the pass. */
const passAnswers = new WeakMap<object, Map<string, "found" | "missing">>();

/** Notes that the tracker returned the card in this pass (a list read shows it), so it is not read again. */
export function noteCardFound(ctx: Pick<TickCtx, "tally">, card: string): void {
  const seen = passAnswers.get(ctx.tally) ?? new Map<string, "found" | "missing">();
  seen.set(card, "found");
  passAnswers.set(ctx.tally, seen);
}

/**
 * Asks the tracker for the card, once a pass. "missing" is the tracker's own not-found answer, such
 * as for a fixture card of a proof harness; any other failure (network, login, no connection) is
 * "unknown", so an outage never hides a real card. A card that is returned is stored beside its
 * stage. The pass-budget deferral (`TickDeferred`) is thrown for the caller to handle.
 * Both landed-card flag rules use this one read.
 */
export async function readLandedCard(
  ctx: Pick<TickCtx, "config" | "env" | "tracker" | "store" | "life" | "tally">,
  project: string,
  card: string,
  options: { readonly cached?: boolean } = {},
): Promise<"found" | "missing" | "unknown"> {
  // An id that is no tracker id names no tracker card: the read would throw, so it is missing.
  if (!trackerIdSafe(card).success) return "missing";
  const seen = passAnswers.get(ctx.tally)?.get(card);
  if (seen !== undefined) return seen;
  const open = openConnection(ctx.config, project, ctx.env, ctx.tracker);
  if (!open.ok) return "unknown";
  // A card that the tracker once returned exists: its cached row answers with no read. A caller
  // that needs the card's fresh state does not ask for this.
  if (
    options.cached === true &&
    ctx.store.trackerCardRowsById(trackerIdOf(card)).some((r) => r.connection === open.value.name)
  ) {
    return "found";
  }
  // A stored not-found answer holds for the landing it was given for; a new landing asks again.
  const landing = ctx.store.newestLandingLenient(card);
  const stored = ctx.store
    .cardEventsOfKind(card, "tick.card-missing")
    .findLast((e) => e.data.connection === open.value.name);
  if (stored !== undefined && landing !== null && stored.data.landing === landing.id)
    return "missing";
  const read = await readCard(open.value, card);
  if (read.ok) {
    rememberRead({ store: ctx.store, clock: ctx.life.clock }, open.value, read.value);
    noteCardFound(ctx, card);
    return "found";
  }
  if (read.error.kind !== "tracker" || read.error.error.kind !== "not-found") return "unknown";
  if (landing !== null)
    ctx.store.appendEvent("tick.card-missing", {
      project,
      card,
      connection: open.value.name,
      landing: landing.id,
    });
  const seenNow = passAnswers.get(ctx.tally) ?? new Map<string, "found" | "missing">();
  seenNow.set(card, "missing");
  passAnswers.set(ctx.tally, seenNow);
  return "missing";
}

/** True when the tracker says the card does not exist; a deferred or failed read says no. */
async function missingInTracker(ctx: TickCtx, project: string, card: string): Promise<boolean> {
  try {
    return (await readLandedCard(ctx, project, card, { cached: true })) === "missing";
  } catch (e) {
    // A read the pass budget defers gives no answer: the flag stays, as it did before the read.
    if (e instanceof TickDeferred) return false;
    throw e;
  }
}

/** One `tick.deferral` for a landed card id that the Linear id parser rejects. */
function noteRejectedId(ctx: TickCtx, project: string, card: string): void {
  const key = `rejected-id:${card}`;
  if (ctx.store.eventsWithKey("tick.deferral", key).length > 0) return;
  ctx.store.appendEvent("tick.deferral", {
    project,
    card,
    stage: "card",
    key,
    error: "the landed card id is not a tracker id",
  });
}

/**
 * Rule 3: flags each landed card of the project that has no closeout after the grace time. A card
 * that the tracker reports as not found is skipped.
 */
export async function closeoutHandoff(
  ctx: TickCtx,
  project: string,
  flags: FlagWritten[],
): Promise<void> {
  const connection = ctx.config.projects?.[project]?.connection;
  if (connection === undefined) return;
  const now = ctx.life.clock.now();
  const maxAgeMs = tickCloseoutMaxAgeDays(ctx.config) * DAY_MS;
  for (const { card, landed, closeout } of closeoutsOf(ctx.store.fold(closeoutsFold), connection)) {
    if (landed === undefined || !flaggable(now - landed.at, maxAgeMs)) continue;
    // A closeout from before the latest landing belongs to the earlier landing: flag again.
    if (closeout !== undefined && closeout > landed.id) continue;
    if (!trackerIdSafe(card).success) {
      // The tracker cannot name such a card, so a flag could never be read: one note, no flag.
      noteRejectedId(ctx, project, card);
      continue;
    }
    if (await missingInTracker(ctx, project, card)) continue;
    const flag = recordFlag(ctx, project, {
      card,
      key: String(landed.id),
      text: noCloseoutLine(card, project),
    });
    if (flag !== null) flags.push(flag);
  }
}
