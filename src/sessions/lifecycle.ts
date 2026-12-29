import { existsSync, readFileSync, statSync } from "node:fs";
import type { Clock } from "../core/clock.ts";
import { allowedLaunchModel, type Config, type ResumeRate } from "../core/config.ts";
import { clockDeadline, settleWithin } from "../core/deadline.ts";
import { Deferred } from "../core/deferred.ts";
import { goneChecksFold } from "../core/folds/gone-checks.ts";
import { CardId, cardRefSafe } from "../core/ids.ts";
import { savedLeadPolicy } from "../core/lead-policy.ts";
import type { Lock } from "../core/locks.ts";
import { heldRefusal } from "../core/provider-hold.ts";
import { formatRefusal, NONE, type Refusal, typedRefusal } from "../core/refusal.ts";
import { confirmedVerifierProject } from "../core/repositories.ts";
import { assertNever, err, ok, type Result } from "../core/result.ts";
import { isEmRole } from "../core/role-rank.ts";
import { requiresCardEvidenceMembership } from "../core/spec-evidence.ts";
import {
  type AutoResumeCause,
  type ClearedInbox,
  type EventRow,
  ExitReason,
  type MessageRow,
  type SegmentSettings,
  type SessionRow,
  type Store,
} from "../core/store.ts";
import { recordOverride } from "../flow/accept.ts";
import { failedCriteria } from "../flow/acceptance.ts";
import { callerOf } from "../messages/address.ts";
import { wakePointer } from "../messages/pointer.ts";
import {
  deliveryText,
  type OwnerPush,
  ownerPushOf,
  type ResumeInstruction,
  unresolvedRefusal,
} from "../messages/render.ts";
import { cardRecords, cardWorkerHost, waivedReasons } from "../pmv/pmv.ts";
import type { WorkerCallError, WorkerClient } from "../remote/worker.ts";
import { isBoxFullReason } from "../remote/worker.ts";
import { deciderHolds } from "../tick/block-decider.ts";
import { openRefusalBlocker } from "../tick/blocker.ts";
import { dueMessages, startsSession } from "../tick/message-wake.ts";
import { openWaitStops } from "../tick/open-wait.ts";
import { activeParks, OWNER_NEED_PARK, parkText, setterRole, unparkRefusal } from "../tick/park.ts";
import type { GitRunner } from "../vcs/git.ts";
import {
  ADMISSION_NO_BLOCKER,
  admit,
  admitRefusal,
  type CardState,
  liftNoProgressPark,
  noteAdmissionRefusal,
  type Override,
  projectStopRefusal,
  readCardState,
} from "./admit.ts";
import { cleanEnds } from "./clean-end.ts";
import { capHoldOf, capHoldText } from "./clear-blocks.ts";
import { codexConfigRefusal } from "./codex/launch.ts";
import { withFirstPrompt } from "./first-prompt.ts";
import { leftForLimit } from "./limit-quiet.ts";
import { MACHINE_CHECK_MS, type Reach } from "./machine-reach.ts";
import { paneForTyping, paneHoldsDraft } from "./pane-text.ts";
import {
  machineCanStart,
  type Placement,
  placeEngineer,
  startBarred,
  unhealthyOf,
} from "./place.ts";
import { NO_LOGIN_DETAIL, onlyNoLogin } from "./preflight.ts";
import {
  isPendingRemoteStart,
  isStartingLocally,
  neverLaunched,
  refOf,
  sessionAddress,
  statusRefOf,
  usesCodexSession,
} from "./ref.ts";
import { freshConversationMessage, type Moved, movedMessage, type Relocator } from "./relocate.ts";
import { runnerFor } from "./remote-runner.ts";
import { renderContinuation, resumeContinuation } from "./resume-continuation.ts";
import { flavorOfTarget, releasePolicyOf, writeRolePrompt } from "./roles.ts";
import {
  describeSessionError,
  type LaunchChoice,
  messageReaderOf,
  type SessionError,
  type SessionRunner,
  type SessionSpec,
  type SessionTarget,
  type StopOutcome,
  type StopPath,
  segmentReaderOf,
  type TranscriptReader,
  testSessionOf,
  transcriptReaderOf,
} from "./runner.ts";
import { hashSessionSecret, newSessionSecret } from "./secret.ts";
import type { Slot, SlotLedger } from "./slots.ts";
import { boxRefusal, cardLock, HQ, holdSlot, refusal, sessionsLock } from "./spawn.ts";
import type { StandaloneLimits } from "./standalone-slots.ts";
import { addressOf, ownedBy } from "./target.ts";
import { verifierTrackerKey } from "./verifier-tracker-key.ts";
import { waitRunning } from "./wait-lock.ts";
import {
  isSettled,
  MAX_POINTERS_PER_MESSAGE,
  parentOf,
  pointerAllowed,
  pointerAttempts,
  TOOL_UNREADABLE_QUIET_S,
  WAKE_AFTER_S,
  wakeAllowed,
} from "./wake.ts";
import { bringToTip, recreateWorktree } from "./worktrees.ts";

const HOUR_MS = 60 * 60 * 1000;

/** The message a resumed session gets when `devd resume` has no --message. */
const DEFAULT_RESUME_MESSAGE = "You were stopped and are now resumed. Continue where you stopped.";

export type StagedPointerRetry = {
  readonly text: string;
  readonly onSubmitted: () => void;
};

export type LifecycleDeps = {
  readonly store: Store;
  readonly runner: SessionRunner;
  /** The runner for a session on another machine; without it such a session errors. */
  readonly runnerFor?: (machine: string) => SessionRunner;
  /** The config's machines, for the slots a remote resume counts. */
  readonly machines?: Config["machines"];
  /** The total Engineer cap from the config; absent means none. */
  readonly maxEngineers?: number | undefined;
  /** The limits of a standalone install (no `machines`, no `hq`); absent on any other install. */
  readonly standalone?: StandaloneLimits | undefined;
  readonly clock: Clock;
  /**
   * The boot time, in epoch ms, of the machine that ran a session; null when unknown.
   * Absent means HQ's own uptime for an HQ row and unknown for any other.
   */
  readonly bootMs?: (machine: string) => Promise<number | null>;
  /** The automatic-resume rate of a TL or EM, from the machine config; the default when unset. */
  readonly resumeRate?: (role: "em" | "operator" | "tl") => ResumeRate;
  /** The config, for the owner's quiet hours in the EM's delivery text. */
  readonly config?: Partial<Config>;
  readonly lockDir: string;
  /** This machine's box slot ledger; an Engineer's slot is released when its exit is recorded. */
  readonly slots?: SlotLedger | undefined;
  /** Where the role prompt files are written. */
  readonly rolesDir: string;
  /** Refreshes the saved card text before an Engineer resumes; the warning line, or null. */
  readonly refreshCard?: (row: SessionRow) => Promise<string | null>;
  /**
   * False on a worker: HQ owns automatic recovery, with the whole history, so a worker
   * neither resumes sessions nor clears blocks. Absent means true.
   */
  readonly recoverSessions?: boolean;
  /**
   * The total time `refreshSessions` may spend on final-usage reads of gone rows. Absent
   * means no limit. With it, a machine that failed in the pass or on its first read is skipped.
   */
  readonly usageShareMs?: number;
  /** Starts a stopped machine and waits until it answers; absent means no wake. */
  readonly ensure?: (alias: string) => Promise<Result<void, string>>;
  /** Progress lines of a wake, for the command's stderr. */
  readonly report?: (line: string) => void;
  /** Reads a machine's power state before any ssh call; absent means every machine is read. */
  readonly reach?: Reach;
  /** Starts a gone Engineer on another machine when its own has no free slot; absent means it never moves. */
  readonly relocate?: Relocator;
  /** Runs git on HQ, to make a missing worktree again before an Engineer resumes; absent means it does not. */
  readonly git?: GitRunner;
  /** Runs git on a machine: HQ's runner for `hq`, else through the transport. Absent without machines. */
  readonly gitOn?: (machine: string) => GitRunner;
  /** True when the tracker shows the row's card reopened after landing; absent means never. */
  readonly reopened?: (row: SessionRow) => Promise<boolean>;
  /** True on a worker: HQ wrote the message with its continuation facts, so the worker adds none. */
  readonly workerResume?: boolean;
  /** The devd home's `waits` directory, where `devd inbox --wait` keeps its lock files. */
  readonly waitsDir?: string;
  /**
   * Types a pointer into a live session's prompt, as `devd tell --pane` does, and acks
   * nothing. Tick records a submitted or uncertain pointer until it is consumed.
   * Returns why it did not, or null. Absent means no poll backstop.
   */
  readonly typeInto?: (
    row: SessionRow,
    text: string,
    onSubmitted?: () => void,
    retryStagedPointer?: StagedPointerRetry,
  ) => Promise<string | null>;
};

/** The runner that controls `row`: the local one for HQ, else the machine's. */
export function runnerOf(
  row: SessionRow,
  deps: Pick<LifecycleDeps, "runner" | "runnerFor">,
): SessionRunner {
  if (row.machine === HQ) return deps.runner;
  if (deps.runnerFor !== undefined) return deps.runnerFor(row.machine);
  return runnerFor(row.machine, noWorker, deps.runner);
}

const noWorker: WorkerClient = (() => {
  const gone = async () =>
    err<WorkerCallError>({
      kind: "not-run",
      detail: "this host has no machines configured",
    });
  return {
    start: gone,
    live: gone,
    status: gone,
    usage: gone,
    buckets: gone,
    idle: gone,
    pane: gone,
    keys: gone,
    activity: gone,
    scan: gone,
    stop: gone,
    stopUnit: gone,
    sweep: gone,
    resume: gone,
    login: gone,
  };
})();

/** A row's name in a warning: a remote row also names its machine. */
const labelOf = (row: SessionRow): string => (row.machine === HQ ? row.name : sessionAddress(row));

const lines = (warning: string | null): string[] => (warning === null ? [] : [warning]);

/** Runs `refreshCard` for an Engineer row. A rejection becomes the warning. */
async function refreshEngineerCard(row: SessionRow, deps: LifecycleDeps): Promise<string | null> {
  if (row.role !== "engineer" || deps.refreshCard === undefined) return null;
  try {
    return await deps.refreshCard(row);
  } catch (e) {
    // A deferred read is not a failure: the caller leaves the resume for a later pass.
    if (e instanceof Deferred) throw e;
    return `could not refresh the card text: ${(e instanceof Error ? e.message : String(e)).replace(/\r?\n/g, " ")}`;
  }
}

/** The card text a remote Engineer's resume carries: HQ's copy, as just refreshed. */
function cardTextOf(row: SessionRow, deps: LifecycleDeps): Pick<SessionSpec, "cardText"> {
  if (row.role !== "engineer" || row.machine === HQ || row.card_id === null) return {};
  const text = deps.store.latestCardText(row.card_id);
  if (text === null) return {};
  return {
    cardText: { connection: text.connection, title: text.title, description: text.description },
  };
}

/** A remote Engineer's resume says whether the card is reopened, so its worker rebuilds as HQ would. */
async function remoteReopened(
  row: SessionRow,
  deps: LifecycleDeps,
): Promise<Pick<SessionSpec, "reopened">> {
  if (row.role !== "engineer" || row.machine === HQ || row.card_id === null) return {};
  return (await reopenedForResume(row, deps)) ? { reopened: true } : {};
}

export type LifecycleError =
  | { readonly kind: "not-found"; readonly session: string }
  | { readonly kind: "refused"; readonly reason: string; readonly full?: boolean }
  | { readonly kind: "lock"; readonly detail: string }
  | { readonly kind: "session"; readonly error: SessionError; readonly full?: boolean };

export function describeLifecycleError(error: LifecycleError): string {
  switch (error.kind) {
    case "not-found":
      return `no session named ${error.session}`;
    case "refused":
      return `refused: ${error.reason}`;
    case "lock":
      return `another devd session command is running: ${error.detail}`;
    case "session":
      return describeSessionError(error.error);
    default:
      return assertNever(error);
  }
}

/**
 * The session `key` names: a session id, a name (`eng:A-1`) or an address (`hq/eng:A-1`).
 * A name used by several sessions over time means the live one, else the latest.
 */
export function findSession(store: Store, key: string): SessionRow | null {
  const rows = store.listSessions();
  const byId = rows.find((r) => r.session_id === key);
  if (byId !== undefined) return byId;
  const slash = key.indexOf("/");
  const machine = slash < 0 ? null : key.slice(0, slash);
  const name = slash < 0 ? key : key.slice(slash + 1);
  const all = rows.filter((r) => r.name === name && (machine === null || r.machine === machine));
  return all.find((r) => r.status !== "gone") ?? all.at(-1) ?? null;
}

/** The target of an Engineer row: its card, and the tools, model and flavor its spawn chose. */
function engineerTargetOf(row: SessionRow): SessionTarget | null {
  const card = cardRefSafe(row.card_id);
  if (!card.success) return null;
  return {
    role: "engineer",
    card: card.data,
    ...(row.extra_tools === undefined ? {} : { extraTools: row.extra_tools }),
    ...(row.launch_model === undefined ? {} : { model: row.launch_model }),
    ...(row.launch_runner && row.launch_provider
      ? { launch: { runner: row.launch_runner, provider: row.launch_provider } }
      : {}),
    ...(row.verifier === true ? { verifier: true } : {}),
    ...(row.tester === true ? { tester: true } : {}),
  };
}

/** The target of a row. An Engineer keeps the tools and the model its spawn chose. */
export function targetOf(row: SessionRow): SessionTarget | null {
  switch (row.role) {
    case "em":
      return { role: "em" };
    case "operator":
      return { role: "operator" };
    case "tl":
      return row.project === null ? null : { role: "tl", project: row.project };
    case "planner": {
      if (row.project === null) return null;
      const prefix = `planner:${row.project}:`;
      const topic = row.name.startsWith(prefix) ? row.name.slice(prefix.length) : "";
      return topic === "" ? null : { role: "planner", project: row.project, topic };
    }
    case "retro": {
      const period = row.name.startsWith("retro:") ? row.name.slice("retro:".length) : "";
      return period === "" ? null : { role: "retro", period };
    }
    case "engineer":
      return engineerTargetOf(row);
    default:
      // A stored role that no spawn target names: an old row, which does not resume.
      return null;
  }
}

/** Each attempt of a governed issue keeps its launch, including an owner recovery. */
function hasPinnedLeadLaunch(row: SessionRow, store: Pick<Store, "leadPolicySnapshot">): boolean {
  if (
    row.role !== "engineer" ||
    row.project === null ||
    row.card_id === null ||
    row.tester === true
  )
    return false;
  return (
    savedLeadPolicy(store, row.project, row.card_id) !== null &&
    row.launch_runner !== undefined &&
    row.launch_provider !== undefined &&
    row.launch_model !== undefined
  );
}

/** For legacy Engineer launches, the current configuration still constrains the stored model. */
export function launchTargetOf(
  row: SessionRow,
  config: Partial<Config> | undefined,
  store?: Pick<Store, "leadPolicySnapshot">,
): SessionTarget | null {
  const target = targetOf(row);
  if (
    target?.role !== "engineer" ||
    target.launch?.runner === "codex" ||
    target.model === undefined ||
    config === undefined
  )
    return target;
  if (store !== undefined && hasPinnedLeadLaunch(row, store)) return target;
  return { ...target, model: allowedLaunchModel(config, target.model) };
}

/** Runs writes at once, or holds them until `commit` when `current` says whether they may land. */
function writer(current: (() => boolean) | undefined) {
  const held: (() => void)[] = [];
  return {
    put: (write: () => void) => (current === undefined ? write() : held.push(write)),
    commit: (): boolean => {
      if (current === undefined) return true;
      if (!current()) return false;
      for (const write of held) write();
      return true;
    },
  };
}

/**
 * Reads the session's transcript and stores its usage, then its token buckets; a failure is
 * returned as a warning. The usage warning comes first, and a bucket read never changes the
 * usage figures or the result of the usage read.
 */
/** One measure: `answered` is true when a failed usage read is the machine's own answer. */
type Measured = {
  readonly warning: string | null;
  readonly usageRead: boolean;
  readonly answered?: boolean;
};

async function measureBoth(
  row: SessionRow,
  deps: LifecycleDeps,
  current?: () => boolean,
  left?: () => number,
): Promise<Measured> {
  const runner = runnerOf(row, deps);
  const transcriptReader = transcriptReaderOf(runner);
  if (transcriptReader !== null)
    return measureTogether(
      row,
      deps,
      transcriptReader.measureTranscript.bind(transcriptReader),
      current,
    );
  return measureSeparate(row, deps, runner, current, left);
}

/** True when a usage read failed with the machine's own answer. */
const answeredError = (read: Result<unknown, SessionError>): boolean =>
  !read.ok && read.error.kind === "usage-failed" && read.error.answered === true;

/**
 * True when the usage read failed with the machine's own answer and the buckets read was
 * answered too: a later read with no answer still counts against the machine.
 */
const machineAnswered = (
  usage: Result<unknown, SessionError>,
  buckets: Result<unknown, SessionError>,
): boolean => answeredError(usage) && (buckets.ok || answeredError(buckets));

/** The turns of a session's transcript since its newest stored turn; undefined for no reader. */
function readTurns(row: SessionRow, deps: LifecycleDeps) {
  const since = deps.store.newestTurnAt(row.session_id) ?? undefined;
  return messageReaderOf(runnerOf(row, deps))?.messages(refOf(row), since);
}

async function measureSeparate(
  row: SessionRow,
  deps: LifecycleDeps,
  runner: SessionRunner,
  current?: () => boolean,
  left?: () => number,
): Promise<Measured> {
  // Each remote read gets the time that is left, so its ssh child is killed at the limit.
  const opts = () => (left === undefined ? undefined : { timeoutMs: Math.max(1, left()) });
  const { put, commit } = writer(current);
  const usage = await runner.usage(refOf(row), opts());
  // A usage call that settled after the limit starts no further call.
  if (current?.() === false) return { warning: null, usageRead: false };
  if (usage.ok && usage.value !== null) {
    const value = usage.value;
    put(() => deps.store.recordSessionUsage(row.session_id, value));
  }
  const buckets = await runnerOf(row, deps).buckets(refOf(row), opts());
  if (current?.() === false) return { warning: null, usageRead: false };
  if (buckets.ok && buckets.value !== null) {
    const value = buckets.value;
    put(() => deps.store.recordSessionBuckets(row.session_id, value));
  }
  const messages = await readTurns(row, deps);
  if (messages?.ok === true && messages.value !== null) {
    const value = messages.value;
    put(() => deps.store.recordSegmentMessages(row.session_id, value));
  }
  if (!commit()) return { warning: null, usageRead: false };
  const segmentsFailed = messages?.ok === false ? messages.error : null;
  const failed = !usage.ok ? usage.error : !buckets.ok ? buckets.error : segmentsFailed;
  return {
    warning: failed === null ? null : `${labelOf(row)}: ${describeSessionError(failed)}`,
    usageRead: usage.ok && segmentsFailed === null,
    answered: machineAnswered(usage, buckets),
  };
}

async function measureTogether(
  row: SessionRow,
  deps: LifecycleDeps,
  read: TranscriptReader["measureTranscript"],
  current?: () => boolean,
): Promise<Measured> {
  const result = await read(refOf(row), deps.store.transcriptState(row.session_id));
  if (current?.() === false) return { warning: null, usageRead: false };
  if (result.ok && result.value !== null) {
    const value = result.value;
    if (value.stage !== undefined) {
      // Another measure of the session committed first: this one writes nothing.
      if (!deps.store.commitTranscript(row.session_id, value.stage, value))
        return { warning: null, usageRead: false };
    } else {
      deps.store.recordSessionUsage(row.session_id, value.usage);
      if (value.buckets !== null) deps.store.recordSessionBuckets(row.session_id, value.buckets);
      deps.store.recordSegmentMessages(row.session_id, value.messages);
    }
  }
  return {
    warning: result.ok ? null : `${labelOf(row)}: ${describeSessionError(result.error)}`,
    usageRead: result.ok,
  };
}

/** The segment a resume opens: the settings the runner asks for, from before the launch. */
function resumeSettings(row: SessionRow, launchedAt: number, deps: LifecycleDeps): SegmentSettings {
  const target = launchTargetOf(row, deps.config, deps.store);
  const settings =
    target === null ? undefined : segmentReaderOf(runnerOf(row, deps))?.segmentSettings(target);
  return { ...settings, at: launchedAt };
}

async function measure(
  row: SessionRow,
  deps: LifecycleDeps,
  current?: () => boolean,
): Promise<string | null> {
  return (await measureBoth(row, deps, current)).warning;
}

/** The tick rule that ended a session and why: both go into its `session.exit` event. */
export type StopRule = {
  readonly name: string;
  readonly why: string;
  /** Runs in the exit transaction only after this call stops a live process. */
  readonly onConfirmedStop?: () => void;
};

/**
 * Records a live session's exit after a last read of its usage. When that read fails,
 * the row keeps no `final_usage_at`, and the next `devd sessions` reads it again.
 */
export async function exit(
  row: SessionRow,
  reason: ExitReason | null,
  deps: LifecycleDeps,
  by?: string,
  stop?: { readonly actor: string; readonly reason: string },
  rule?: StopRule,
  afterRecord?: () => void,
  took?: StopPath,
): Promise<string | null> {
  const { warning, usageRead } = await measureBoth(row, deps);
  // A process that ended with no reason after devd asked for its stop is that stop, not a crash.
  const unexplained = reason === null && by === undefined && stop === undefined;
  const asked = unexplained ? openStopAsk(row.session_id, deps.store) : null;
  const stored =
    asked !== null
      ? asked.reason
      : unexplained
        ? ((await cleanEnds([row], new Map(), deps)).get(row.session_id) ?? null)
        : reason;
  deps.store.atomicallyNow(() => {
    const done =
      asked !== null
        ? deps.store.recordSessionExit(
            row.session_id,
            stored,
            asked.by,
            asked.record,
            asked.rule,
            took,
          )
        : deps.store.recordSessionExit(row.session_id, stored, by, stop, rule, took);
    if (done) afterRecord?.();
  });
  if (row.role === "engineer" && row.machine === HQ) deps.slots?.releaseNamed(row.name);
  if (usageRead) deps.store.markFinalUsage(row.session_id);
  return warning;
}

/**
 * The newest `session.stop-asked` of a session that still counts: newer than the session's
 * newest start or resume, and not answered as failed by the worker. A stop request that got
 * no answer counts, because the worker may have ended the process after the pass gave up.
 */
function openStopAsk(
  sessionId: string,
  store: Store,
): {
  readonly reason: ExitReason;
  readonly by: string | undefined;
  readonly record: { readonly actor: string; readonly reason: string } | undefined;
  readonly rule: { readonly name: string; readonly why: string } | undefined;
} | null {
  const events = store
    .eventsOfKind("session.stop-asked", "session.stop-answered", "session.start", "session.resume")
    .filter((e) => e.data.session === sessionId);
  const begun = events
    .filter((e) => e.kind === "session.start" || e.kind === "session.resume")
    .reduce((newest, e) => Math.max(newest, e.id), 0);
  const failed = new Set(
    events.filter((e) => e.kind === "session.stop-answered").map((e) => e.data.asked),
  );
  const asked = events
    .filter((e) => e.kind === "session.stop-asked" && e.id > begun && !failed.has(e.id))
    .at(-1);
  if (asked === undefined) return null;
  const d = asked.data;
  const reason = ExitReason.safeParse(d.reason);
  if (!reason.success) return null;
  const text = (v: unknown) => (typeof v === "string" ? v : undefined);
  const actor = text(d.actor);
  const why = text(d.stop_reason);
  const rule = text(d.rule);
  return {
    reason: reason.data,
    by: text(d.by),
    record: actor === undefined || why === undefined ? undefined : { actor, reason: why },
    rule: rule === undefined ? undefined : { name: rule, why: text(d.why) ?? "" },
  };
}

/**
 * Written before the stop call, for a session on another machine: a stop that answers too
 * late still leaves who asked for it and why. Returns the event id.
 */
function noteStopAsked(
  row: SessionRow,
  store: Store,
  ask: {
    readonly reason: ExitReason;
    readonly by: string | undefined;
    readonly record: { readonly actor: string; readonly reason: string } | undefined;
    readonly rule: StopRule | undefined;
  },
): number | undefined {
  if (row.machine === HQ) return undefined;
  return store.appendEvent("session.stop-asked", {
    session: row.session_id,
    reason: ask.reason,
    ...(ask.by === undefined ? {} : { by: ask.by }),
    ...(ask.record === undefined
      ? {}
      : { actor: ask.record.actor, stop_reason: ask.record.reason }),
    ...(ask.rule === undefined ? {} : { rule: ask.rule.name, why: ask.rule.why }),
  });
}

/** The worker answered in time (the stop failed, or the process had already ended): the request no longer counts. */
function noteStopAnswered(row: SessionRow, store: Store, asked: number | undefined): void {
  if (asked !== undefined)
    store.appendEvent("session.stop-answered", { session: row.session_id, asked });
}

/** One stop of the session's runner, with the path it reported. */
async function stopRunner(row: SessionRow, deps: LifecycleDeps) {
  let took: StopPath | undefined;
  const stopped = await runnerOf(row, deps).stop(refOf(row), (p) => {
    took = p;
  });
  return { stopped, took };
}

/** The exit reason devd records for its own stop: none when the process had already ended. */
function stopReason(outcome: StopOutcome, reason: ExitReason): ExitReason | null {
  return outcome === "already-ended" ? null : reason;
}

export type Stopped = {
  readonly address: string;
  /** True when the process had already ended: the exit is recorded with no reason. */
  readonly alreadyGone: boolean;
  readonly warnings: readonly string[];
  /** How a stop of this call ended the unit; unset when it ended by itself. */
  readonly path?: StopPath | undefined;
};

/**
 * A row HQ marked gone is stopped only when named by its exact session id and its unit
 * still runs on its machine (see `reconcileGone`); its recorded exit stays as it was.
 */
async function stopGone(
  row: SessionRow,
  key: string,
  deps: LifecycleDeps,
  stop?: { readonly actor: string; readonly reason: string },
): Promise<Result<Stopped, LifecycleError>> {
  const address = sessionAddress(row);
  const notRunning = err<LifecycleError>({
    kind: "refused",
    reason: `${address} is not running`,
  });
  if (key !== row.session_id) return notRunning;
  const runner = runnerOf(row, deps);
  const status = await runner.status(statusRefOf(row));
  if (!status.ok) return err({ kind: "session", error: status.error });
  if (status.value === "stopped") return notRunning;
  const stopped = await runner.stop(refOf(row));
  if (!stopped.ok) return err({ kind: "session", error: stopped.error });
  if (stop !== undefined && stopped.value === "stopped")
    deps.store.recordStopOfGone(row.session_id, stop.actor, stop.reason);
  return ok({ address, alreadyGone: false, warnings: [] });
}

/**
 * `devd stop`: ends a live session and records the exit with reason `stop`. `by` names the
 * TL or EM session that ran the stop; its exit sends the TL no tell.
 */
export async function stopSession(
  key: string,
  deps: LifecycleDeps,
  by?: string,
  actor?: string,
): Promise<Result<Stopped, LifecycleError>> {
  const lock = await sessionsLock(deps);
  if (!lock.ok) return err({ kind: "lock", detail: lock.error });
  try {
    return await stopSessionLocked(key, deps, "stop", by, actor);
  } finally {
    lock.value.release();
  }
}

/** What the worker's `live` list says of a row's unit: gone from it, held by it, or not read. */
type UnitRead = "absent" | "held" | "unknown";

/**
 * Reads the worker's `live` list whole, with no error, for the row's exact session id. HQ has
 * no list of its own: a row on HQ is `absent` and keeps its one direct read.
 */
async function unitRead(row: SessionRow, deps: LifecycleDeps): Promise<UnitRead> {
  if (row.machine === HQ) return "absent";
  const listed = await runnerOf(row, deps).machineSessions();
  if (!listed.ok) return "unknown";
  return listed.value.some((s) => s.sessionId === row.session_id) ? "held" : "absent";
}

/**
 * Whether a read that says the row's unit ended may end the row: only when the worker's
 * list does not hold it. A list that holds it writes one `session.exit-held` event.
 */
export async function unitCheck(
  row: SessionRow,
  deps: LifecycleDeps,
  caller: string,
): Promise<UnitRead> {
  const read = await unitRead(row, deps);
  if (read === "held")
    deps.store.appendEvent("session.exit-held", {
      session: row.session_id,
      machine: row.machine,
      caller,
    });
  return read;
}

/** The warning of a row that stays running because its worker still lists the unit, or could not say. */
function exitHeldWarning(row: SessionRow, read: UnitRead): string {
  return read === "held"
    ? `${labelOf(row)}: its status read ended but the worker's live list holds the unit; the row stays running`
    : `${labelOf(row)}: its status read ended and the worker's live list could not be read; the row stays running`;
}

/**
 * True when a remote worker answered `unknown` for the row and its `live` listing, read
 * whole and with no error, holds no entry with the row's exact session id. Any other
 * answer is no proof.
 */
async function workerProvesAbsent(
  row: SessionRow,
  error: SessionError,
  deps: LifecycleDeps,
): Promise<boolean> {
  if (row.machine === HQ || error.kind !== "status-failed" || error.unknown !== true) return false;
  return (await unitRead(row, deps)) === "absent";
}

/**
 * Whether the row's session has already ended: "stopped" when its status says so and the
 * worker's list lacks it, "proven" when its worker answered unknown and proves absence,
 * "held" when it says stopped but the list holds the unit or could not be read, null when
 * it may run.
 */
async function endedAlready(
  row: SessionRow,
  deps: LifecycleDeps,
): Promise<Result<"stopped" | "proven" | "held" | null, SessionError>> {
  const status = await runnerOf(row, deps).status(statusRefOf(row));
  if (status.ok) {
    if (status.value !== "stopped") return ok(null);
    return ok((await unitCheck(row, deps, "endedAlready")) === "absent" ? "stopped" : "held");
  }
  return (await workerProvesAbsent(row, status.error, deps)) ? ok("proven") : err(status.error);
}

/**
 * Who stopped a session and why. A rule stop records the rule's `why`, and with no actor the
 * tick: a stop with no rule keeps its actor and the exit reason word.
 */
function stopRecordOf(
  actor: string | undefined,
  reason: ExitReason,
  rule: StopRule | undefined,
): { readonly actor: string; readonly reason: string } | undefined {
  if (actor === undefined && rule === undefined) return undefined;
  return { actor: actor ?? "tick", reason: rule?.why ?? reason };
}

/** The warning when a stop answered `already-ended` but the worker's list holds the unit or was unreadable. */
async function heldAfterStop(
  row: SessionRow,
  outcome: StopOutcome,
  deps: LifecycleDeps,
): Promise<string | null> {
  if (outcome !== "already-ended") return null;
  const read = await unitCheck(row, deps, "stopSessionLocked");
  return read === "absent" ? null : exitHeldWarning(row, read);
}

/** Record the request, call the runner, and drop the request when the worker answered in time. */
async function askRunnerToStop(
  row: SessionRow,
  deps: LifecycleDeps,
  ask: Parameters<typeof noteStopAsked>[2],
): ReturnType<typeof stopRunner> {
  const asked = noteStopAsked(row, deps.store, ask);
  const answer = await stopRunner(row, deps);
  if (!answer.stopped.ok || answer.stopped.value !== "stopped")
    noteStopAnswered(row, deps.store, asked);
  return answer;
}

/** `stopSession` for a caller that already holds the sessions lock, which is not re-entrant. */
export async function stopSessionLocked(
  key: string,
  deps: LifecycleDeps,
  reason: ExitReason = "stop",
  by?: string,
  actor?: string,
  rule?: StopRule,
): Promise<Result<Stopped, LifecycleError>> {
  const row = findSession(deps.store, key);
  if (row === null) return err({ kind: "not-found", session: key });
  const stop = stopRecordOf(actor, reason, rule);
  if (row.status === "gone") return await stopGone(row, key, deps, stop);
  if (isPendingRemoteStart(row))
    return err({
      kind: "session",
      error: {
        kind: "stop-failed",
        detail:
          "the remote launch is pending confirmation; wait for reconciliation before stopping it",
      },
    });
  const seen = await endedAlready(row, deps);
  if (!seen.ok) return err({ kind: "session", error: seen.error });
  const address = sessionAddress(row);
  if (seen.value === "held")
    return ok({
      address,
      alreadyGone: false,
      warnings: [exitHeldWarning(row, "held")],
    });
  if (seen.value !== null) {
    const warning = await exit(
      row,
      seen.value === "proven" ? reason : null,
      deps,
      undefined,
      undefined,
      rule,
    );
    return ok({
      address,
      alreadyGone: true,
      warnings: warning === null ? [] : [warning],
    });
  }
  const { stopped, took } = await askRunnerToStop(row, deps, { reason, by, record: stop, rule });
  if (!stopped.ok) return err({ kind: "session", error: stopped.error });
  const held = await heldAfterStop(row, stopped.value, deps);
  if (held !== null) return ok({ address, alreadyGone: false, warnings: [held] });
  const warning = await exit(
    row,
    stopReason(stopped.value, reason),
    deps,
    by,
    // Only a stop that ended a live process shows intent; an ended process may be a crash.
    stopped.value === "stopped" ? stop : undefined,
    rule,
    stopped.value === "stopped" ? rule?.onConfirmedStop : undefined,
    took,
  );
  return ok({
    address,
    alreadyGone: stopped.value === "already-ended",
    warnings: warning === null ? [] : [warning],
    path: took,
  });
}

function isDirectory(path: string): boolean {
  return existsSync(path) && statSync(path).isDirectory();
}

/** Failed resumes with "worktree missing" after which devd stops retrying a session. */
const MAX_WORKTREE_MISSING = 3;

/** True when a resume of the gone `row` here fails because its worktree path is missing. */
function worktreeMissing(row: SessionRow): boolean {
  return row.status === "gone" && row.machine === HQ && !isDirectory(row.cwd);
}

/**
 * Counts a resume of `row` that failed with "worktree missing", in the shared count; the
 * third failure gives the session up.
 */
function noteWorktreeMissing(row: SessionRow, store: Store): void {
  const reason = `worktree ${row.cwd} is missing`;
  store.recordWorktreeMissing(
    row.session_id,
    MAX_WORKTREE_MISSING,
    reason,
    `devd gave up resuming session ${row.name}: ${reason}, ${MAX_WORKTREE_MISSING} resumes failed. It resumes by itself when the path exists again, or run devd resume ${row.name} once it does.`,
  );
}

/** Counts a failed restart when the runner says the worktree is missing, as a remote worker does. */
function noteRestartFailure(row: SessionRow, error: LifecycleError, store: Store): void {
  if (error.kind !== "session") return;
  if (/worktree .*missing/i.test(describeSessionError(error.error)))
    noteWorktreeMissing(row, store);
}

/** `resumableHere`, counting a "worktree missing" refusal. */
function resumableHereNoted(row: SessionRow, deps: LifecycleDeps): Result<SessionTarget, Unfit> {
  const target = resumableHere(row, deps);
  if (!target.ok && worktreeMissing(row)) noteWorktreeMissing(row, deps.store);
  return target;
}

/** `resumable`, counting a "worktree missing" refusal. */
function resumableNoted(
  row: SessionRow,
  deps: LifecycleDeps,
  live = false,
): Result<SessionTarget, string> {
  const target = resumable(row, deps, live);
  if (!target.ok && worktreeMissing(row)) noteWorktreeMissing(row, deps.store);
  return target;
}

/**
 * Another machine for a gone Engineer whose own has no free slot: the home machine is left
 * out, and `placeEngineer` picks among the rest by the rules of a new Engineer. A refusal
 * names the home machine's reason and the others'.
 */
async function placeElsewhere(
  row: SessionRow,
  deps: LifecycleDeps,
  homeText: string,
  skip: ReadonlySet<string> = new Set(),
): Promise<Result<Placement, string>> {
  if (usesCodexSession(row))
    return err(`${homeText}; the Codex conversation must stay on ${row.machine}`);
  const { relocate, machines } = deps;
  if (row.card_id !== null && deps.store.getWorktree(row.card_id, row.machine)?.retained === true)
    return err(`${homeText}; the inherited worktree must stay on ${row.machine}`);
  if (row.card_id !== null && deps.store.cardRepos(row.card_id).length > 1)
    return err(`${homeText}; a card of several repositories must stay on ${row.machine}`);
  if (relocate === undefined || machines === undefined || row.role !== "engineer")
    return err(homeText);
  // A card whose proof must come from one worker moves only to that worker.
  const records = row.card_id === null ? [] : cardRecords(deps.store, row.card_id);
  const host = cardWorkerHost(records, machines);
  if (host === row.machine)
    return err(`${homeText}; the card's post-deploy proof must come from ${host}`);
  const others = Object.fromEntries(
    Object.entries(machines).filter(
      ([a]) => a !== row.machine && !skip.has(a) && (host === null || a === host),
    ),
  );
  const placed = placeEngineer({
    machines: others,
    project: row.repo_key ?? row.project ?? "",
    running: deps.store.runningSessions(),
    reachable: await relocate.reachable(),
    excludeHq: true,
    maxEngineers: deps.maxEngineers,
    unhealthy: unhealthyOf(deps.store, machines),
  });
  if (placed.ok) return placed;
  // The full hosts and who holds their slots; a cap or an unreachable host adds nothing.
  const full = /\[[^\]]*\]$/.exec(placed.error)?.[0];
  return err(full === undefined ? homeText : `${homeText}; elsewhere: ${full}`);
}

/** Every edit root of an Engineer whose card has several worktrees on its machine. */
function editRoots(row: SessionRow, store: Store): { worktrees?: string[] } {
  if (row.role !== "engineer" || row.card_id === null) return {};
  const paths = store.worktreesOf(row.card_id, row.machine).map((w) => w.path);
  return paths.length > 1 ? { worktrees: paths } : {};
}

/** Makes each missing worktree of the session's card again: its own, then one per other repo. */
async function recreateAll(
  row: SessionRow,
  git: GitRunner,
  store: Store,
  reopened: boolean,
): Promise<Result<boolean, string>> {
  const own = await recreateWorktree(row, git, reopened);
  if (!own.ok) return own;
  const others = await recreateOthers(row, git, store, reopened);
  return others.ok ? own : others;
}

/**
 * Makes each missing worktree of the other repos of the session's card again. A card of one
 * repo has none, and no git runs.
 */
export async function recreateOthers(
  row: SessionRow,
  git: GitRunner,
  store: Store,
  reopened = false,
): Promise<Result<boolean, string>> {
  if (row.card_id === null) return ok(false);
  for (const w of store.worktreesOf(row.card_id, HQ)) {
    if (w.path === row.cwd) continue;
    const other = { cwd: w.path, card_id: row.card_id };
    const made = await recreateWorktree(other, git, reopened, w.clone_root);
    if (!made.ok) return made;
  }
  return ok(false);
}

/**
 * Whether a person stopped this TL row: gone with exit reason stop, and a stop actor that is
 * not `devd` or `tick` (code). A null actor, as on an older stop, counts as a person.
 */
export function tlStoppedByPerson(tl: SessionRow | null | undefined): boolean {
  return (
    tl?.status === "gone" &&
    tl.exit_reason === "stop" &&
    tl.stop_actor !== "devd" &&
    tl.stop_actor !== "tick"
  );
}

/** A TL that a person stopped holds automatic actions for its Engineers. */
export function projectStopHolds(row: SessionRow, store: Store): boolean {
  if (row.role !== "engineer" || row.project === null) return false;
  return tlStoppedByPerson(store.newestSessionNamed(`tl:${row.project}`));
}

/** The newest `verifier.checkout` event of the card that made `path` on HQ, or undefined. */
function recordedVerifierCheckout(
  store: Store,
  card: string,
  path: string,
): { readonly clone: string; readonly commit: string } | undefined {
  const made = store
    .eventsOfKind("verifier.checkout")
    .filter((e) => e.data.card === card && e.data.path === path && e.data.machine === HQ)
    .at(-1)?.data;
  return typeof made?.clone === "string" && typeof made.commit === "string"
    ? { clone: made.clone, commit: made.commit }
    : undefined;
}

/**
 * Makes the missing checkout of a verifier again, detached at the landing commit that devd
 * recorded when it first made it. A path that exists is never touched.
 */
async function recreateVerifierCheckout(
  row: SessionRow,
  git: GitRunner,
  store: Store,
): Promise<Result<boolean, string>> {
  if (isDirectory(row.cwd) || row.card_id === null) return ok(false);
  const made = recordedVerifierCheckout(store, row.card_id, row.cwd);
  if (made === undefined) return err(`worktree ${row.cwd} is missing and has no recorded landing`);
  const at = (args: string[]) => git({ cwd: made.clone, args, timeoutMs: 60_000 });
  // A repo with no origin has nothing to fetch; the commit must then be there already.
  await at(["fetch", "origin"]);
  const has = await at(["rev-parse", "--verify", "--quiet", `${made.commit}^{commit}`]);
  if (!has.ok || has.value.exitCode !== 0)
    return err(`worktree ${row.cwd} is missing and ${made.clone} has no commit ${made.commit}`);
  await at(["worktree", "prune"]);
  const added = await at(["worktree", "add", "--detach", row.cwd, made.commit]);
  if (!added.ok) return added;
  return added.value.exitCode === 0
    ? ok(true)
    : err(`worktree ${row.cwd} could not be made again: ${added.value.stderr.trim()}`);
}

/** The blocker of a verifier whose checkout is missing; null when it is there or no project is known. */
function openVerifierBlocker(row: SessionRow, store: Store): number | null {
  const card = row.card_id;
  if (card === null || row.project === null || isDirectory(row.cwd)) return null;
  return store.openBlocker({
    card,
    project: row.project,
    cause: "resume.verifier-worktree-missing",
    detail: `the verifier worktree ${row.cwd} is missing; devd makes it again at the landing commit`,
    remedy_kind: "self",
    remedy: "",
    recheck: JSON.stringify({ kind: "path-exists", path: row.cwd }),
    stage: store.cardStageLabel(card),
  }).blocker.id;
}

/** True for a gone verifier on HQ whose checkout devd recorded, so that it can make it again. */
function recreatableVerifier(row: SessionRow, store: Store): boolean {
  return (
    row.verifier === true &&
    row.card_id !== null &&
    recordedVerifierCheckout(store, row.card_id, row.cwd) !== undefined
  );
}

/**
 * Whether an automatic resume of `row` may go on. A given-up session is skipped while its
 * worktree path is missing; when the path exists again the give-up is cleared and the count
 * restarts at 0.
 */
export function autoResumeAllowed(row: SessionRow, store: Store): boolean {
  if (!store.resumeGaveUp(row.session_id)) return true;
  // A worker path cannot be checked from here: only a manual resume that succeeds clears it,
  // or a FAIL verdict of the live check, which resets the count before it sends the card back.
  if (row.machine !== HQ) return false;
  // A verifier's checkout is made again at its landing commit, so a missing one does not hold it.
  if (!isDirectory(row.cwd) && !recreatableVerifier(row, store)) return false;
  store.resetResumeCount(row.session_id);
  return true;
}

/**
 * The session's target when it may resume here, or why it may not. With `live`, a
 * running session passes the status check and its own slot counts as free.
 */
function resumable(
  row: SessionRow,
  deps: LifecycleDeps,
  live = false,
): Result<SessionTarget, string> {
  const found = resumableHere(row, deps, live);
  return found.ok ? found : err(found.error.text);
}

/** A live writer owns its worktree, not the clone shared by other worktrees. */
function worktreeHeldBy(row: SessionRow, others: readonly SessionRow[]): string | null {
  if (row.role !== "engineer") return null;
  const holder = others.find(
    (r) =>
      r.role === "engineer" &&
      r.verifier !== true &&
      r.machine === row.machine &&
      r.status !== "gone" &&
      r.cwd === row.cwd,
  );
  return holder === undefined ? null : `${holder.name} already holds the worktree ${row.cwd}`;
}

/** Why a session may not resume on its machine; `full` is set when only a slot or the cap is missing. */
type Unfit = { readonly text: string; readonly full: false } | FullHome;
type FullHome = { readonly text: string; readonly full: true; readonly target: SessionTarget };

function resumableHere(
  row: SessionRow,
  deps: LifecycleDeps,
  live = false,
): Result<SessionTarget, Unfit> {
  const { store } = deps;
  const address = sessionAddress(row);
  const no = (text: string) => err<Unfit>({ text, full: false });
  if (!live && row.status !== "gone") return no(`${address} is not gone (${row.status})`);
  // A remote worker checks its own worktree when it resumes.
  if (row.machine === HQ && !isDirectory(row.cwd))
    return no(`${address}'s worktree ${row.cwd} is missing`);
  const target = launchTargetOf(row, deps.config, deps.store);
  if (target === null) return no(`${address} has no card or project to resume for`);
  // An unreachable row still owns its name, so it refuses a second session like a running one.
  const owners = store.liveSessions();
  const others = owners.filter((r) => r.session_id !== row.session_id);
  const held = worktreeHeldBy(row, others);
  if (held !== null) return no(held);
  const refused = refusal(target, live ? others : owners);
  if (refused !== null) return no(refused.detail);
  const slotted = store.runningSessions().filter((r) => !live || r.session_id !== row.session_id);
  // A session resumes on the machine it ran on, so its Engineers count against that
  // machine's slots.
  if (target.role === "engineer") {
    const full = noRoomFor(row, deps, slotted);
    if (full !== null) return err({ text: full, full: true, target });
  }
  return ok(target);
}

/** The refusal text when the Engineer row has no free slot on its machine, else null. */
function noRoomFor(
  row: SessionRow,
  deps: LifecycleDeps,
  slotted: readonly SessionRow[],
): string | null {
  const room =
    row.machine === HQ && deps.machines?.[HQ] === undefined
      ? hqRoom(slotted, deps.maxEngineers, deps.standalone, row.verifier === true)
      : remoteRoom(row, deps, slotted);
  return room.ok ? verifierRoom(row, slotted, deps.standalone) : room.error;
}

function hqRoom(
  running: readonly SessionRow[],
  maxEngineers: number | undefined,
  standalone?: StandaloneLimits | undefined,
  verifier = false,
): Result<unknown, string> {
  return placeEngineer({
    machines: undefined,
    project: "",
    running,
    reachable: new Set(),
    maxEngineers,
    standaloneSlots: standalone?.slots,
    // A verifier of a standalone install holds no Engineer slot.
    verifierOnHq: standalone !== undefined && verifier,
  });
}

/**
 * The refusal text when a verifier row of a standalone install resumes while as many verifiers
 * as `hq_verifier_slots` allows already run, else null. `running` leaves out the row itself.
 */
function verifierRoom(
  row: SessionRow,
  running: readonly SessionRow[],
  standalone: StandaloneLimits | undefined,
): string | null {
  if (standalone === undefined || row.verifier !== true || row.machine !== HQ) return null;
  const busy = running.filter(
    (r) => r.verifier === true && r.machine === HQ && r.status !== "gone",
  ).length;
  return busy >= standalone.verifiers
    ? `${busy} of ${standalone.verifiers} verifier slots are in use`
    : null;
}

/**
 * Whether the row's machine has a free slot. A machine that takes no new Engineers still
 * lets its existing Engineers resume, so `engineers` is not applied here.
 */
function remoteRoom(
  row: SessionRow,
  deps: LifecycleDeps,
  running: readonly SessionRow[],
): Result<unknown, string> {
  const machine = deps.machines?.[row.machine];
  if (machine === undefined)
    return err(`${sessionAddress(row)} ran on ${row.machine}, which the config does not list`);
  // Offer the original clone; other worktrees there do not consume this session's slot.
  const project = row.repo_key ?? row.project ?? "";
  return placeEngineer({
    machines: {
      [row.machine]: {
        ...machine,
        engineers: true,
        repos: { [project]: [row.clone_root ?? row.cwd] },
      },
    },
    project,
    running,
    reachable: new Set([row.machine]),
    maxEngineers: deps.maxEngineers,
  });
}

/**
 * With `req.clearInbox`, acks the session's pending messages except `req.keep`, then runs
 * the runner's resume. A failed resume puts the acks of this call back. An Engineer on
 * this machine holds a box slot for the resume; the slot goes back when the resume fails.
 * Returns what the clear acked (null without `clearInbox`) and the warnings of the slot
 * handoff.
 */
async function restartAfterClear(
  row: SessionRow,
  req: ResumeRequest,
  target: SessionTarget,
  message: string,
  deps: LifecycleDeps,
  move: Placement | null = null,
): Promise<Result<RestartOutcome, LifecycleError>> {
  // A move starts on another machine, which keeps its own slots; HQ's ledger is not used.
  const slot = move === null ? await takeResumeSlot(row, deps) : ok(null);
  if (!slot.ok) return slot;
  const addrs = ownedBy(row);
  let cleared: ClearedInbox | null = null;
  if (req.clearInbox === true) {
    const res = deps.store.clearInbox(addrs, req.keep ?? []);
    if (!res.ok) {
      slot.value?.release();
      return err({
        kind: "refused",
        reason: `--keep ${res.error.id} is not a pending message of ${req.session}`,
      });
    }
    cleared = res.value;
  }
  const undo = () => {
    if (cleared !== null) deps.store.restoreAcks(cleared.ids, addrs);
    slot.value?.release();
  };
  let moved: Moved | null = null;
  try {
    const launched = await launch(row, req, target, message, deps, move);
    if (!launched.ok) {
      undo();
      // A worker's box-full reply is a failed start with the refusal text: keep the full flag.
      const full = "detail" in launched.error && isBoxFullReason(launched.error.detail);
      return err({ kind: "session", error: launched.error, ...(full ? { full } : {}) });
    }
    moved = launched.value;
  } catch (e) {
    undo();
    throw e;
  }
  const held = await holdResumeSlot(slot.value, row, deps);
  if (held === null) return ok({ cleared, warnings: [], moved });
  if (!held.stopped) return ok({ cleared, warnings: [held.detail], moved });
  undo();
  return err({
    kind: "refused",
    reason: `${sessionAddress(row)} was stopped again: ${held.detail}`,
  });
}

/** Stores the new machine of a moved session and its worktree; returns the output lines. */
function recordMove(old: SessionRow, to: Placement, moved: Moved, deps: LifecycleDeps): string[] {
  deps.store.atomically(() => {
    deps.store.rehomeSession(old.session_id, {
      machine: to.machine,
      handle: moved.handle,
      cwd: moved.cwd,
      ...(old.repo_key === undefined || to.repoPath == null ? {} : { clone_root: to.repoPath }),
    });
    deps.store.setSessionSecretHash(old.session_id, moved.secretHash);
    deps.store.recordWorktree({
      card_id: old.card_id ?? "",
      machine: to.machine,
      path: moved.cwd,
      branch: moved.branch,
      created_at: deps.clock.now(),
    });
  });
  return [
    `${sessionAddress(old)} started on ${to.machine} because ${old.machine} has no free slot`,
    ...moved.notes,
  ];
}

function stagingProjectForResume(row: SessionRow, deps: LifecycleDeps): string | undefined {
  if (row.role !== "engineer" || row.tester === true) return undefined;
  if (row.verifier !== true) return row.project ?? undefined;
  if (
    deps.config?.hq !== undefined &&
    deps.store.eventWhere(
      "worker.placed-by-headquarters",
      { session: row.session_id },
      "newest",
    ) !== null
  )
    return row.project ?? undefined;
  if (row.card_id === null) return undefined;
  const landing = deps.store.newestLanding(row.card_id);
  if (landing?.commit == null) return undefined;
  const started = deps.store.eventWhere(
    "verify.started",
    { card: row.card_id, session: row.session_id },
    "newest",
  );
  if (started?.data.seq !== landing.seq || started.data.commit !== landing.commit) return undefined;
  return confirmedVerifierProject(
    deps.config?.projects,
    deps.store,
    row.card_id,
    row.project,
    landing,
    row.repo_key,
  );
}

function stagingSettingsForResume(
  row: SessionRow,
  deps: LifecycleDeps,
): Pick<SessionSpec, "verifierStaging" | "verifierEnv" | "trackerKey"> {
  const project = stagingProjectForResume(row, deps);
  if (project === undefined || row.machine !== HQ) return {};
  const entry = deps.config?.projects?.[project];
  return {
    verifierStaging: entry?.verifier_staging,
    verifierEnv: entry?.verifier_env,
    trackerKey:
      row.verifier === true ? verifierTrackerKey(deps.config, project, process.env) : undefined,
  };
}

/** The project's extra writable paths, for the sandbox of an Engineer's launch; its row names the project. */
function writableOfResume(
  row: SessionRow,
  deps: LifecycleDeps,
): Pick<SessionSpec, "extraWritable"> {
  if (row.role !== "engineer" || row.project == null) return {};
  return { extraWritable: deps.config?.projects?.[row.project]?.engineer_writable ?? [] };
}

/**
 * Resumes the session with a new secret. A session on this machine gets a secret made here;
 * a session on another machine makes its own and reports the hash. The new hash replaces the
 * stored one only after the process runs, so a failed resume leaves the old secret valid.
 * A worker that already runs the session under a secret HQ does not hold counts as resumed.
 */
async function resumeWithSecret(
  row: SessionRow,
  deps: LifecycleDeps,
  spec: SessionSpec,
): Promise<Result<void, SessionError>> {
  const secret = row.machine === HQ ? newSessionSecret() : undefined;
  const res = await runnerOf(row, deps).resume(refOf(row), {
    ...spec,
    secret,
    ...stagingSettingsForResume(row, deps),
  });
  if (!res.ok) {
    // A launch can fail after its process started (a timeout, a slow check). That process
    // holds the new secret, so the last launch wins.
    if (
      secret !== undefined &&
      res.error.kind === "resume-failed" &&
      res.error.secretTaken === true
    )
      deps.store.setSessionSecretHash(row.session_id, hashSessionSecret(secret));
    else if (res.error.kind === "resume-failed" && res.error.liveSecretHash !== undefined)
      deps.store.setSessionSecretHash(row.session_id, res.error.liveSecretHash);
    return res;
  }
  // The worker resumed nothing. A secret HQ does not hold proves an earlier resume there whose
  // reply was lost, and HQ takes it; the secret HQ holds means the row is not gone there.
  if (
    res.value?.alreadyRunning === true &&
    res.value.secretHash === deps.store.sessionSecretHash(row.session_id)
  ) {
    // The worker started nothing and sent no first prompt, so the session gets it as a message.
    restoreFromLiveList(deps.store, row, spec.firstMessage);
    return ok(undefined);
  }
  const hash = res.value?.secretHash ?? (secret === undefined ? null : hashSessionSecret(secret));
  if (hash !== null) deps.store.setSessionSecretHash(row.session_id, hash);
  return ok(undefined);
}

/**
 * Makes a gone row running again because its worker still runs the unit, and sends the
 * session `text` as a devd message, since no start sent it a first prompt. One write serves
 * the resume answer and the orphan check. Returns false, and writes nothing, when the row is
 * not gone.
 */
export function restoreFromLiveList(store: Store, row: SessionRow, text: string): boolean {
  return store.atomicallyNow(() => {
    if (!store.markSessionResumed(row.session_id, {}, undefined, undefined, { by: "live-list" }))
      return false;
    store.addDevdMessage({
      kind: "wait-ended",
      type: "message",
      from: "devd",
      to: row.name,
      ...(row.card_id === null ? {} : { card_id: row.card_id }),
      text,
    });
    return true;
  });
}

/** Build from HQ-visible facts only; a worker path is not a path on HQ. */
async function continuationMessage(
  row: SessionRow,
  message: string,
  deps: LifecycleDeps,
): Promise<string> {
  if (deps.workerResume === true) return message;
  if (row.role !== "engineer" || row.card_id === null || deps.git === undefined) return message;
  const brief =
    row.machine === HQ
      ? await resumeContinuation(row.card_id, row.cwd, deps.store, deps.clock)
      : await renderContinuation(row.card_id, deps.store, null);
  return `${message}\n\n${brief}`;
}

/** Runs the resume on the row's machine, or the start on `move`; the start's result when it moved. */
async function launch(
  row: SessionRow,
  req: ResumeRequest,
  target: SessionTarget,
  message: string,
  deps: LifecycleDeps,
  move: Placement | null,
): Promise<Result<Moved | null, SessionError>> {
  if (move !== null) {
    const prompt = movedMessage(row, move.machine, message);
    return withFirstPrompt(deps.store, row.name, prompt, async () => {
      const refused = req.refusal?.();
      if (refused != null) return err<SessionError>({ kind: "start-failed", detail: refused });
      const res = await (deps.relocate?.start(row, move, prompt) ??
        err<string>("this host cannot start a session on another machine"));
      return res.ok ? res : err<SessionError>({ kind: "start-failed", detail: res.error });
    });
  }
  // A remote row's worker adds the same text itself, on the request that carries the id.
  const delivered = await continuationMessage(
    row,
    req.conversation !== undefined && row.machine === HQ
      ? freshConversationMessage(
          row,
          message,
          req.conversationGone === true ? "file-gone" : "context-limit",
        )
      : message,
    deps,
  );
  // Every read of the resume is done: the caller's check is the last step before the request.
  const refused = req.refusal?.();
  if (refused != null) return err({ kind: "resume-failed", detail: refused });
  const flavor = flavorOfTarget(target);
  const policy = releasePolicyOf(row.cwd);
  const split = deps.store.operatorOn;
  const reopened = await remoteReopened(row, deps);
  const resumed = await withFirstPrompt(deps.store, row.name, delivered, () =>
    resumeWithSecret(row, deps, {
      target,
      cwd: row.cwd,
      ...editRoots(row, deps.store),
      rolePromptFile: writeRolePrompt(deps.rolesDir, target.role, policy, flavor, split),
      firstMessage: delivered,
      ...testSessionOf(req.env),
      ...(target.role === "engineer"
        ? { portBase: deps.store.portBaseOf(target.card, row.machine, deps.clock.now()) }
        : {}),
      ...writableOfResume(row, deps),
      ...cardTextOf(row, deps),
      ...reopened,
      ...remoteChoice(row, req),
      ...(req.conversation === undefined ? {} : { newConversationId: req.conversation }),
      conversationGone: req.conversationGone,
      env: req.env,
      tools: { mcpServers: {}, allowedTools: [] },
    }),
  );
  return resumed.ok ? ok(null) : resumed;
}

type RestartOutcome = {
  readonly cleared: ClearedInbox | null;
  readonly warnings: string[];
  /** Set when the session started on another machine. */
  readonly moved: Moved | null;
};

/**
 * The first message of a resume. For a session that ended blocked with a recorded reason,
 * it states that the block is cleared, what it was and the answer, so the session does not
 * repeat `devd stuck` for it. Any other session gets `message` unchanged.
 */
function unblockNote(
  row: SessionRow,
  by: string,
  message: string,
  store: Store,
  clock: Clock,
): string {
  if (row.exit_reason !== "blocked") return message;
  const reason = store.blockedReason(row.session_id);
  if (reason === null) return message;
  return [
    `Your block is cleared by ${by} at ${new Date(clock.now()).toISOString()}. This is your current state; run devd stuck only for a new blocker, not for this one.`,
    `The block was: ${reason}`,
    `The answer: ${message}`,
    "Continue the work with this answer; do not repeat devd stuck for this blocker.",
  ].join("\n");
}

/** Records that a resume cleared the block of `row`; `answer` is the message before the note. */
function recordUnblocked(row: SessionRow, by: string, answer: string, store: Store): void {
  store.appendEvent("card.unblocked", {
    card: row.card_id,
    session: row.session_id,
    by,
    answer,
  });
}

/** Who a manual resume names as clearing the block. */
/**
 * Who resumed, for the `session.resume` event: the verified instruction's actor, else the tick
 * with the rule that asked, else the calling session, else the owner.
 */
function resumeActor(
  req: ResumeRequest,
  instruction: ResumeInstruction | null,
  store: Store,
  session: string,
): { readonly by: string; readonly rule?: string; readonly stopId?: number } {
  // The stop this resume answers: a session resumed by anyone closes its open stop by its id.
  const stop = req.stopId ?? openWaitStops({ store }).get(session)?.id;
  const bound = stop === undefined ? {} : { stopId: stop };
  // The tick comes first: its message is a verified instruction too, and must not hide the rule.
  if (req.tickRule !== undefined) return { by: "tick", rule: req.tickRule, ...bound };
  if (instruction !== null) return { by: instruction.actor, ...bound };
  const caller = callerOf(req.env, store);
  return { by: caller.ok ? caller.value.from : "owner", ...bound };
}

function resumedBy(req: ResumeRequest, store: Store): string {
  const caller = callerOf(req.env, store);
  if (!caller.ok || caller.value.from === "owner") return "owner";
  return store.getSession(caller.value.from)?.name ?? "owner";
}

/** Validate the caller independently of the display-only resumedBy fallback. */
function verifiedInstruction(
  req: ResumeRequest,
  row: SessionRow,
  store: Store,
): ResumeInstruction | null {
  if (req.exact === true || row.role !== "engineer" || !req.message?.trim()) return null;
  const caller = callerOf(req.env, store);
  if (!caller.ok) return null;
  if (caller.value.from === "owner") return { actor: "owner", instruction: req.message };
  const actor = store.getSession(caller.value.from);
  if (
    actor === null ||
    !(
      isEmRole(actor.role) ||
      (actor.role === "tl" && row.project !== null && actor.project === row.project)
    )
  )
    return null;
  return { actor: actor.session_id, instruction: req.message };
}

export type ResumeOutcome = {
  readonly address: string;
  readonly warnings: string[];
  /** What `--clear-inbox` acked; null without it. */
  readonly cleared: ClearedInbox | null;
};

/**
 * A box slot for an Engineer that resumes on this machine: its resume is a start the
 * old queue system must count. Other roles and machines take none.
 */
async function takeResumeSlot(
  row: SessionRow,
  deps: LifecycleDeps,
): Promise<Result<Slot | null, LifecycleError>> {
  if (row.role !== "engineer" || row.machine !== HQ || deps.slots === undefined) return ok(null);
  const taken = await deps.slots.take(row.name, process.pid, {
    sessionId: row.session_id,
  });
  if (taken.ok) return ok(taken.value);
  const error = taken.error;
  if (error.kind === "lock") return err({ kind: "lock", detail: error.detail });
  if (error.kind === "io") return err({ kind: "refused", reason: error.detail });
  return err({
    kind: "refused",
    reason: `refused ${formatRefusal(boxRefusal(error.detail))}`,
    full: error.kind === "full",
  });
}

/** Points a resumed Engineer's slot at its tmux server; see `holdSlot`. */
async function holdResumeSlot(slot: Slot | null, row: SessionRow, deps: LifecycleDeps) {
  if (slot === null || deps.slots === undefined) return null;
  return holdSlot(slot, refOf(row), deps.slots, runnerOf(row, deps), deps.clock);
}

export type ResumeRequest = {
  readonly override?: Override;
  readonly session: string;
  readonly message: string | undefined;
  /** The caller's environment, as for spawn. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Ack the session's pending messages just before it restarts, except those in `keep`. */
  readonly clearInbox?: boolean;
  readonly keep?: readonly number[];
  /** Send `message` as it is, without the note that tells a blocked session its block is cleared. */
  readonly exact?: boolean;
  /** The caller's last check, made just before each restart request; a text refuses it. */
  readonly refusal?: () => string | null;
  /**
   * Tools and a model for an Engineer, already checked against the caller and the config.
   * The tools are added to the stored ones; the model replaces the stored one. A resume that
   * succeeds stores the result, so later resumes keep it.
   */
  readonly choice?: LaunchChoice;
  /**
   * The id of a new Claude conversation to start instead of continuing the stored one. Set
   * by the resume itself after a context-limit stop; a worker takes it from HQ.
   */
  readonly conversation?: string;
  /** With `conversation`: the stored conversation file is gone, which the first message says. */
  readonly conversationGone?: boolean;
  /** Set by the tick: the rule that asked for this resume. The resume then names the tick as its actor. */
  readonly tickRule?: string;
  /** Set by the tick: the id of the stop this resume answers. Else the session's open stop closes. */
  readonly stopId?: number;
};

/** The stop reason the tick writes when it stops an Engineer at the context limit. */
export const CONTEXT_LIMIT_REASON = "context limit";

/**
 * True when the newest stop reason of the session is the context limit, written in its
 * current run (at or after its latest start or resume). Its conversation cannot continue:
 * the next start is a new conversation. A Codex session has no such start.
 */
function stoppedAtContextLimit(row: SessionRow, store: Store): boolean {
  if (row.role !== "engineer" || usesCodexSession(row)) return false;
  const newest = store
    .eventsOfKind("session.stop-reason")
    .filter((e) => e.data.session === row.session_id)
    .at(-1);
  return (
    newest !== undefined &&
    newest.data.reason === CONTEXT_LIMIT_REASON &&
    newest.at >= Math.max(row.started_at, row.resumed_at ?? 0)
  );
}

/** The id of the new conversation a resume in place starts, or undefined when it continues the stored one. */
function newConversationOf(
  row: SessionRow,
  req: ResumeRequest,
  move: Placement | null,
  store: Store,
): string | undefined {
  if (move !== null || usesCodexSession(row)) return undefined;
  if (req.conversation !== undefined) return req.conversation;
  return stoppedAtContextLimit(row, store) ? crypto.randomUUID() : undefined;
}

/** True when a resume failed with nothing started because its conversation file is gone. */
function conversationFileGone(error: LifecycleError): boolean {
  return (
    error.kind === "session" &&
    error.error.kind === "resume-failed" &&
    error.error.conversationGone === true
  );
}

/** True when HQ's resume of an Engineer in place failed for a missing conversation file, and no new conversation was tried. */
function retryableGone(
  row: SessionRow,
  sent: ResumeRequest,
  attempt: { restarted: Result<RestartOutcome, LifecycleError>; move: Placement | null },
  deps: LifecycleDeps,
): boolean {
  // A worker gives HQ the refusal: HQ chooses the id and stores it.
  return (
    deps.workerResume !== true &&
    !attempt.restarted.ok &&
    attempt.move === null &&
    sent.conversation === undefined &&
    (row.role === "engineer" || row.role === "em") &&
    row.verifier !== true &&
    !usesCodexSession(row) &&
    conversationFileGone(attempt.restarted.error)
  );
}

/**
 * `restartOnSomeHost`, and when an Engineer's stored conversation file is gone, one more
 * start in a new conversation. Returns the last attempt and the request it used.
 */
async function restartOrNewConversation(
  row: SessionRow,
  req: ResumeRequest,
  target: SessionTarget,
  message: string,
  deps: LifecycleDeps,
  move: Placement | null,
): Promise<{
  attempt: Awaited<ReturnType<typeof restartOnSomeHost>>;
  sent: ResumeRequest;
}> {
  const sent = withConversation(row, req, move, deps.store);
  const attempt = await restartOnSomeHost(row, sent, target, message, deps, move);
  if (!retryableGone(row, sent, attempt, deps)) return { attempt, sent };
  const again: ResumeRequest = {
    ...sent,
    conversation: crypto.randomUUID(),
    conversationGone: true,
  };
  const second = await restartOnSomeHost(row, again, target, message, deps, null);
  return second.restarted.ok ? { attempt: second, sent: again } : { attempt: second, sent };
}

/** `req` with the new conversation a resume in place starts, if it starts one. */
function withConversation(
  row: SessionRow,
  req: ResumeRequest,
  move: Placement | null,
  store: Store,
): ResumeRequest {
  const conversation = newConversationOf(row, req, move, store);
  return conversation === undefined ? req : { ...req, conversation };
}

/** A resume keeps the same Codex conversation or the model pinned by the issue's lead. */
function resumeChoiceRefusal(
  row: SessionRow,
  choice: LaunchChoice | undefined,
  store: Store,
): string | null {
  if (choice !== undefined && row.role !== "engineer")
    return "--tool and --model apply to an Engineer only";
  // A row from before runners were stored has none and runs as Claude.
  const stored = row.launch_runner ?? (usesCodexSession(row) ? "codex" : "claude");
  if (choice?.launch !== undefined && choice.launch.runner !== stored)
    return `A resume must keep the runner recorded at launch (${stored}), not ${choice.launch.runner}`;
  if (!usesCodexSession(row)) {
    return choice?.model !== undefined &&
      choice.model !== row.launch_model &&
      hasPinnedLeadLaunch(row, store)
      ? "A policy-bound resume must keep the model recorded at launch"
      : null;
  }
  if (row.native_session_id === undefined)
    return "The Codex session has no recorded native session ID";
  if (choice?.model !== undefined && choice.model !== row.launch_model)
    return "A Codex resume must keep the model recorded at launch";
  return null;
}

/** `row` with the request's choice merged into its stored tools and model. */
function withResumeChoice(row: SessionRow, choice: LaunchChoice | undefined): SessionRow {
  if (choice === undefined) return row;
  const tools = [...new Set([...(row.extra_tools ?? []), ...(choice.extraTools ?? [])])];
  const model = choice.model ?? row.launch_model;
  return {
    ...row,
    ...(tools.length === 0 ? {} : { extra_tools: tools }),
    ...(model === undefined ? {} : { launch_model: model }),
  };
}

/** The merged choice a remote resume sends, so the worker row keeps it too. */
function remoteChoice(row: SessionRow, req: ResumeRequest): Pick<SessionSpec, "choice"> {
  if (req.choice === undefined || row.machine === HQ) return {};
  return {
    choice: {
      ...(row.extra_tools === undefined ? {} : { extraTools: row.extra_tools }),
      ...(row.launch_model === undefined ? {} : { model: row.launch_model }),
    },
  };
}

/**
 * Resumes the session's conversation without a clear. An Engineer on this machine holds a
 * box slot for it; the slot goes back when the resume fails. Returns the warnings of the
 * slot handoff.
 */
async function restartWithSlot(
  row: SessionRow,
  target: SessionTarget,
  message: string,
  env: ResumeRequest["env"],
  deps: LifecycleDeps,
  move: Placement | null = null,
  conversation?: string,
): Promise<Result<{ warnings: string[]; moved: Moved | null }, LifecycleError>> {
  // A move starts on another machine, which keeps its own slots; HQ's ledger is not used.
  const slot = move === null ? await takeResumeSlot(row, deps) : ok(null);
  if (!slot.ok) return slot;
  if (move !== null) {
    const started = await launch(
      row,
      { session: row.name, message, env },
      target,
      message,
      deps,
      move,
    );
    if (!started.ok) return err({ kind: "session", error: started.error });
    return ok({ warnings: [], moved: started.value });
  }
  const delivered = await continuationMessage(
    row,
    conversation !== undefined && row.machine === HQ
      ? freshConversationMessage(row, message, "file-gone")
      : message,
    deps,
  );
  const flavor = flavorOfTarget(target);
  const policy = releasePolicyOf(row.cwd);
  const split = deps.store.operatorOn;
  const reopened = await remoteReopened(row, deps);
  const resumed = await withFirstPrompt(deps.store, row.name, delivered, () =>
    resumeWithSecret(row, deps, {
      target,
      cwd: row.cwd,
      ...editRoots(row, deps.store),
      rolePromptFile: writeRolePrompt(deps.rolesDir, target.role, policy, flavor, split),
      firstMessage: delivered,
      ...(conversation === undefined
        ? {}
        : { newConversationId: conversation, conversationGone: true }),
      ...testSessionOf(env),
      ...(target.role === "engineer"
        ? { portBase: deps.store.portBaseOf(target.card, row.machine, deps.clock.now()) }
        : {}),
      ...writableOfResume(row, deps),
      ...cardTextOf(row, deps),
      ...reopened,
      env,
      tools: { mcpServers: {}, allowedTools: [] },
    }),
  );
  if (!resumed.ok) {
    slot.value?.release();
    return err({ kind: "session", error: resumed.error });
  }
  const held = await holdResumeSlot(slot.value, row, deps);
  if (held === null) return ok({ warnings: [], moved: null });
  slot.value?.release();
  return err({
    kind: "refused",
    reason: `${sessionAddress(row)} could not be resumed: ${held.detail}`,
  });
}

/**
 * `devd resume`: continues a gone session's conversation on its machine, in its working
 * directory, when its role has a free slot. A row that says running whose unit is gone is
 * first recorded as exited. Otherwise a refusal or a failed resume leaves the row
 * unchanged; a successful one makes it running and sets `resumed_at`.
 */
export async function resumeSession(
  req: ResumeRequest,
  deps: LifecycleDeps,
  selected?: SessionRow | null,
): Promise<Result<ResumeOutcome, LifecycleError>> {
  const first =
    selected === undefined
      ? findSession(deps.store, req.session)
      : selected === null
        ? null
        : deps.store.getSession(selected.session_id);
  if (first === null) return err({ kind: "not-found", session: req.session });
  const identity = resumeChoiceRefusal(first, req.choice, deps.store);
  if (identity !== null) return err({ kind: "refused", reason: identity });
  const prepared = await prepareResume(first, deps, req.override);
  if (prepared.refusal !== null) return err({ kind: "refused", reason: prepared.refusal });
  // Every check that needs only HQ's store runs before the start; the locked checks repeat it.
  const early = resumeRefusal(first, req, verifiedInstruction(req, first, deps.store), deps, true);
  if (early !== null) return err({ kind: "refused", reason: early });
  // The start can take minutes, so it runs before the lock.
  const woken = await wakeForRow(first, deps);
  if (!woken.ok) return err({ kind: "refused", reason: woken.error });
  const { release } = woken.value;
  try {
    const lock = await sessionsLock(deps);
    if (!lock.ok) return err({ kind: "lock", detail: lock.error });
    try {
      // The target stays the session resolved above, even if its name moved meanwhile.
      const result = await resumeSessionLocked(req, deps, first.session_id, true, prepared);
      return result.ok
        ? ok({
            ...result.value,
            warnings: [...new Set([...lines(prepared.warning), ...result.value.warnings])],
          })
        : result;
    } finally {
      lock.value.release();
    }
  } finally {
    release();
  }
}

/** How long a resume's claim on a machine lasts when the resume ends without removing it. */
const WAKE_INTENT_MS = 15 * 60_000;

/**
 * Starts the machine of `row` when a resume needs it, before the sessions lock is taken.
 * Does nothing without `ensure`, for HQ, or for a machine that cannot be started. A
 * machine being stopped refuses. A gone row that would be refused starts nothing. A
 * running row starts a machine only when the machine is recorded stopped. While the
 * returned `release` is not called, no sweep stops the machine.
 */
export async function wakeForRow(
  row: SessionRow,
  deps: LifecycleDeps,
): Promise<Result<{ release: () => void }, string>> {
  const woken = await wakeRow(row, deps, true);
  return woken.ok ? woken : err(woken.error.error);
}

/** `wakeForRow`, with the refusal telling whether only a slot or the cap is missing. */
export async function wakeForRowDetailed(
  row: SessionRow,
  deps: LifecycleDeps,
): Promise<Result<{ release: () => void }, { readonly error: string; readonly full: boolean }>> {
  const woken = await wakeRow(row, deps, true);
  return woken.ok ? woken : err({ error: woken.error.error, full: woken.error.full === true });
}

/**
 * True when HQ's own row shows that the worker holds no record of the session: the worker never
 * confirmed its start, so the row is gone with the reserved handle. A stopped worker cannot
 * answer, so waking it for such a row only ends in "the worker said unknown".
 */
function unknownToWorker(row: SessionRow): boolean {
  return row.machine !== HQ && neverLaunched(row);
}

/** True when only a slot or the cap keeps `row` from resuming on its machine, and it could move. */
function movesAway(row: SessionRow, deps: LifecycleDeps, mayMove: boolean): boolean {
  if (!mayMove || deps.relocate === undefined || usesCodexSession(row)) return false;
  const here = resumableHere(row, deps);
  return !here.ok && here.error.full;
}

type WakeFailure = {
  readonly error: string;
  readonly fromEnsure: boolean;
  /** Only a slot or the cap keeps the session from resuming. */
  readonly full?: boolean;
  /** The machine has `engineers=false`, so no start was tried. */
  readonly barred?: boolean;
};

/** Whether a resume of this row must start its home machine, or the check that refuses it. */
function needsStart(
  row: SessionRow,
  deps: LifecycleDeps,
  mayMove: boolean,
  power: string | undefined,
): Result<boolean, WakeFailure> {
  if (row.status === "running") return ok(power === "stopped");
  if (row.status !== "gone") return ok(false);
  // A full home machine is not started: the resume may place the session elsewhere.
  if (movesAway(row, deps, mayMove)) return ok(false);
  const can = resumableHere(row, deps);
  if (!can.ok) return err({ error: can.error.text, fromEnsure: false, full: can.error.full });
  return ok(true);
}

/** `wakeForRow`, with the failure telling whether the start itself failed. */
async function wakeRow(
  row: SessionRow,
  deps: LifecycleDeps,
  mayMove = false,
): Promise<Result<{ release: () => void }, WakeFailure>> {
  const none = ok({ release: () => {} });
  const { ensure, store } = deps;
  if (ensure === undefined || row.machine === HQ) return none;
  const alias = row.machine;
  const power = store.getMachinePower(alias)?.state;
  // A machine that is up needs no start, so `engineers=false` bars only a machine that is not running.
  const barred = power !== "running" && startBarred(deps.machines, alias);
  if (!barred && !machineCanStart(deps.machines, alias)) return none;
  const stopping = err({
    error: `${sessionAddress(row)} ran on ${alias}, which is being stopped; resume again when it is down`,
    fromEnsure: false,
  });
  if (power === "stopping") return stopping;
  const needs = needsStart(row, deps, mayMove, power);
  if (!needs.ok) return needs;
  if (!needs.value) return none;
  if (barred)
    return err({
      error: `${sessionAddress(row)} ran on ${alias}, which is not started: engineers=false`,
      fromEnsure: false,
      barred: true,
    });
  const id = `resume:${row.session_id}:${crypto.randomUUID()}`;
  if (!store.addSpawnIntent(id, alias, WAKE_INTENT_MS)) return stopping;
  const release = () => store.removeSpawnIntent(id);
  deps.report?.(`starting machine ${alias}`);
  const res = await ensure(alias);
  if (!res.ok) {
    release();
    return err({ error: res.error, fromEnsure: true });
  }
  deps.report?.(`machine ${alias} answers`);
  return ok({ release });
}

/**
 * A stopped or ended row whose own unit is still active: the unit is stopped before the launch,
 * with no grace, because the caller holds the sessions lock. A resume never meets "unit already
 * loaded". A status that cannot be read leaves the row as it is.
 */
async function stopLeftoverUnit(
  row: SessionRow,
  deps: LifecycleDeps,
): Promise<Result<SessionRow, LifecycleError>> {
  // A worker machine stops its own leftover unit when it resumes.
  if (row.machine !== HQ) return ok(row);
  const status = await runnerOf(row, deps)
    .status(statusRefOf(row))
    .catch(() => null);
  if (status === null || !status.ok || status.value !== "running") return ok(row);
  // A stop that fails leaves the launch to say so: it refuses a unit that still runs.
  await stopRunner(row, deps);
  return ok(row);
}

/** A row that says running may have lost its unit; records the exit then. Returns the row to resume. */
async function settleRunning(
  row: SessionRow,
  req: ResumeRequest,
  deps: LifecycleDeps,
): Promise<Result<SessionRow, LifecycleError>> {
  const admission = resumeAdmission(row, deps, req.override);
  if (admission !== null) return err({ kind: "refused", reason: admission });
  if (row.state !== "running") return await stopLeftoverUnit(row, deps);
  if (row.status !== "running") return ok(row);
  // A launch in flight has no recorded unit yet; it is not read.
  if (isStartingLocally(row, deps.clock.now())) return ok(row);
  // A row can say running after the machine restarted. Check the unit itself.
  const status = await runnerOf(row, deps).status(statusRefOf(row));
  if (!status.ok)
    return err({
      kind: "refused",
      reason: `${sessionAddress(row)} is marked running and its unit status could not be read (${describeSessionError(status.error)}); nothing was resumed`,
    });
  if (status.value !== "stopped") return ok(row);
  const read = await unitCheck(row, deps, "settleRunning");
  if (read !== "absent")
    return err({
      kind: "refused",
      reason: `${exitHeldWarning(row, read)}; nothing was resumed`,
    });
  await exit(row, null, deps);
  const after = deps.store.getSession(row.session_id);
  return after === null ? err({ kind: "not-found", session: req.session }) : ok(after);
}

/** Where a gone session resumes: its own machine (`move` null), else another one with a free slot. */
async function chooseHost(
  row: SessionRow,
  deps: LifecycleDeps,
  skip: ReadonlySet<string> = new Set(),
): Promise<Result<{ target: SessionTarget; move: Placement | null }, Unfit>> {
  const here = resumableHereNoted(row, deps);
  if (here.ok) return ok({ target: here.value, move: null });
  if (!here.error.full) return err(here.error);
  const placed = await placeElsewhere(row, deps, here.error.text, skip);
  return placed.ok
    ? ok({ target: here.error.target, move: placed.value })
    : err({ ...here.error, text: placed.error });
}

type Skipped = { readonly machine: string; readonly why: string };

/**
 * True when the resume failed because the new host's login preflight found no claude.ai
 * login, and that is the only failure the refusal lists. The refusal puts each failed
 * check on its own line, indented two spaces: `  <check>: <detail>`.
 */
function isNoLogin(error: LifecycleError): boolean {
  if (error.kind !== "session") return false;
  return onlyNoLogin(describeSessionError(error.error));
}

/**
 * Restarts on `move`; a missing login there lets it try the next host with a free slot.
 * Returns the last result and the host it ran on. With no host left, writes the block.
 */
async function restartOnSomeHost(
  row: SessionRow,
  req: ResumeRequest,
  target: SessionTarget,
  message: string,
  deps: LifecycleDeps,
  first: Placement | null,
): Promise<{
  restarted: Result<RestartOutcome, LifecycleError>;
  move: Placement | null;
}> {
  const skipped: Skipped[] = [];
  let move = first;
  let restarted = await restartAfterClear(row, req, target, message, deps, move);
  // Only a missing login on the new host lets the resume try the next host.
  while (!restarted.ok && isNoLogin(restarted.error)) {
    skipped.push({ machine: move?.machine ?? row.machine, why: NO_LOGIN_DETAIL });
    // The Engineer's own host counts as skipped too: only another host is offered next.
    const next = await placeElsewhere(
      row,
      deps,
      `${row.machine} is skipped`,
      new Set(skipped.map((s) => s.machine)),
    );
    if (!next.ok) {
      return { restarted: err(blockAfterSkips(row, skipped, next.error, deps)), move: null };
    }
    move = next.value;
    restarted = await restartAfterClear(row, req, target, message, deps, move);
  }
  return { restarted, move };
}

/** Writes one blocked event and one tell for a resume that ran out of hosts; the refusal to return. */
function blockAfterSkips(
  row: SessionRow,
  skipped: readonly Skipped[],
  left: string,
  deps: LifecycleDeps,
): LifecycleError {
  const reason = `${sessionAddress(row)} could not be resumed on any host. Skipped: ${skipped.map((s) => `${s.machine}: ${s.why}`).join("; ")}. Other hosts: ${left}`;
  deps.store.atomically(() => {
    deps.store.appendEvent("card.blocked", {
      card: row.card_id,
      session: row.session_id,
      reason,
    });
    deps.store.addDevdMessage({
      kind: row.project !== null ? "hosts-refused-lead" : "hosts-refused-em",
      type: "message",
      from: "poll",
      to: row.project !== null ? `tl:${row.project}` : "owner",
      text: `${reason}. Fix the hosts, then run devd resume ${row.name}.`,
    });
  });
  return { kind: "refused", reason };
}

/** Include the inbox that the explicit resume will leave pending. */
function resumeDelivery(
  req: ResumeRequest,
  row: SessionRow,
  store: Store,
  answer: string,
  wrapped: string,
  instruction: ResumeInstruction | null,
): string {
  if (row.role !== "engineer" || req.exact === true) return req.exact === true ? answer : wrapped;
  const pending = store
    .pendingMessages(ownedBy(row))
    .filter((m) => req.clearInbox !== true || (req.keep ?? []).includes(m.id));
  return pending.length === 0
    ? wrapped
    : `${wrapped}\n\n${deliveryText(pending, instruction, undefined, "after-action")}`;
}

/** The first refusal of a manual resume: edited card text, then pending instructions with no continuation. */
function manualRefusal(
  row: SessionRow,
  req: ResumeRequest,
  instruction: ResumeInstruction | null,
  store: Store,
  manual: boolean,
): string | null {
  return capRefusal(row, store, manual) ?? unresolvedResume(row, req, instruction, store, manual);
}

/** The refusal of a manual Engineer resume while the review cap that blocked it is not cleared. */
function capRefusal(row: SessionRow, store: Store, manual: boolean): string | null {
  if (!manual || row.role !== "engineer" || row.card_id === null) return null;
  const hold = capHoldOf(store, row.card_id, row.session_id);
  if (hold === null) return null;
  store.appendEvent("session.resume-held", {
    session: row.session_id,
    card: row.card_id,
    gate: hold.gate,
    cap: hold.cap,
    attempts: hold.attempts,
  });
  return capHoldText(row.card_id, hold);
}

/** The refusal of a manual Engineer resume that leaves pending instructions with no valid continuation. */
function unresolvedResume(
  row: SessionRow,
  req: ResumeRequest,
  instruction: ResumeInstruction | null,
  store: Store,
  manual: boolean,
): string | null {
  if (!manual || row.role !== "engineer" || req.exact === true) return null;
  const pending = store
    .pendingMessages(ownedBy(row))
    .filter((m) => req.clearInbox !== true || (req.keep ?? []).includes(m.id));
  return unresolvedRefusal(pending, instruction);
}

/** The refusal for a host that cannot take the session; `full` marks a slot or cap wait. */
function refusedFor(unfit: Unfit): LifecycleError {
  return { kind: "refused", reason: unfit.text, full: unfit.full };
}

/** One refusal path for HQ entry points; worker execution was already admitted on HQ. */
function resumeAdmission(row: SessionRow, deps: LifecycleDeps, decision?: Override): string | null {
  if (deps.recoverSessions === false) return null;
  const refused = projectStopHolds(row, deps.store)
    ? projectStopRefusal(row.project)
    : admitRefusal("resume", row, deps, decision);
  if (refused === null) return null;
  noteAdmissionRefusal(deps.store, row, refused.detail);
  if (row.card_id !== null && !ADMISSION_NO_BLOCKER.includes(refused.cause))
    openRefusalBlocker(deps.store, row.project, row.card_id, refused);
  return refused.detail;
}

/**
 * Why HQ's settings cannot reach this ordinary Codex Engineer, or null. Every resume path (the
 * command, the tick and a recovery) prepares through here before any request to a machine.
 */
export function launchSettingsRefusal(
  row: SessionRow,
  deps: Pick<LifecycleDeps, "config" | "store">,
): string | null {
  if (deps.config === undefined || row.role !== "engineer" || row.card_id === null) return null;
  return codexConfigRefusal(deps.config, deps.store, {
    card: row.card_id,
    runner: row.launch_runner ?? undefined,
    verifier: row.verifier === true,
    tester: row.tester === true,
  });
}

/** The refusal of a resume whose card's current tracker project cannot be read. */
export function trackerProjectRefusal(card: string | null, warning: string | null): Refusal {
  return typedRefusal(
    "tracker-project-unconfirmed",
    "resume.tracker-project-unconfirmed",
    NONE,
    `cannot confirm the current tracker project for ${card}: ${warning ?? "tracker refresh is unavailable"}`,
    "a card whose tracker project devd can read now",
    "none: devd reads the tracker again on the next pass",
  );
}

/**
 * The refusal of a resume of a session whose provider is held, or null. A worker resumes nothing
 * by itself, so it reads no hold. The refusal is a wait: it leaves no note and no blocker.
 */
export function heldResumeRefusal(
  row: SessionRow,
  deps: Pick<LifecycleDeps, "store" | "clock" | "recoverSessions">,
): string | null {
  if (deps.recoverSessions === false) return null;
  return heldRefusal(deps.store, usesCodexSession(row) ? "codex" : "claude", deps.clock.now());
}

/** Resolve fresh text before any wake; recheck immediately before runner execution too. */
export async function prepareResume(
  row: SessionRow,
  deps: LifecycleDeps,
  decision?: Override,
  prepared?: { refusal: string | null; warning: string | null },
  holdChecked = false,
): Promise<{ refusal: string | null; warning: string | null }> {
  // The hold is read once, before any stop: a restart that stopped the session already passed it.
  const held = prepared === undefined && !holdChecked ? heldResumeRefusal(row, deps) : null;
  if (held !== null) return { refusal: held, warning: null };
  const unenforced = launchSettingsRefusal(row, deps);
  if (unenforced !== null) return { refusal: unenforced, warning: null };
  const tracked =
    deps.recoverSessions !== false &&
    row.role === "engineer" &&
    row.card_id !== null &&
    requiresCardEvidenceMembership(deps.config ?? {}, deps.store, row.project, row.card_id);
  const warning =
    prepared === undefined || tracked ? await refreshEngineerCard(row, deps) : prepared.warning;
  if (tracked && decision === undefined && (warning !== null || deps.refreshCard === undefined)) {
    const refused = trackerProjectRefusal(row.card_id, warning);
    noteAdmissionRefusal(deps.store, row, refused.detail);
    if (row.card_id !== null) openRefusalBlocker(deps.store, row.project, row.card_id, refused);
    return { refusal: refused.detail, warning };
  }
  return { refusal: resumeAdmission(row, deps, decision), warning };
}

function resumeRefusal(
  row: SessionRow,
  req: ResumeRequest,
  instruction: ResumeInstruction | null,
  deps: LifecycleDeps,
  manual: boolean,
): string | null {
  if (deps.recoverSessions === false) return null;
  return (
    resumeAdmission(row, deps, req.override) ??
    (req.override === undefined ? manualRefusal(row, req, instruction, deps.store, manual) : null)
  );
}

function resumeOverride(row: SessionRow, req: ResumeRequest, store: Store): number | undefined {
  if (req.override === undefined || row.card_id === null) return undefined;
  const connection =
    store.trackerCardRow(row.card_id)?.connection ??
    store.latestCardText(row.card_id)?.connection ??
    "";
  return recordOverride(
    store,
    row.card_id,
    connection,
    req.override.actor,
    req.override.reason,
    "resume",
  );
}

function resumeRow(req: ResumeRequest, store: Store, pinned?: string): SessionRow | null {
  return pinned === undefined ? findSession(store, req.session) : store.getSession(pinned);
}

/** How long a resume waits for its card lock; only an outcome write of the card holds it, for ms. */
const RESUME_CARD_LOCK_MS = 5_000;

/**
 * Takes the lock of the row's card, for an Engineer with a card; null for any other row. An
 * outcome of that card takes the same lock, so while a resume holds it from its read of the row
 * until the resume is written, the outcome lands before or after the restart, never inside it.
 */
async function takeCardLock(
  row: SessionRow,
  deps: LifecycleDeps,
): Promise<Result<Lock | null, string>> {
  if (row.role !== "engineer" || row.card_id === null) return ok(null);
  return cardLock(deps, row.card_id, RESUME_CARD_LOCK_MS);
}

/**
 * An override resume records that the holds it went past no longer hold: the session runs, so its
 * open wait ends, and an operator park ends when the actor may lift it. Returns a note for each
 * park that stays. An owner need is not touched: only `devd owner-need` ends it.
 */
function clearOverriddenHolds(row: SessionRow, req: ResumeRequest, store: Store): string[] {
  const { override } = req;
  if (override === undefined || row.card_id === null) return [];
  const card = row.card_id;
  const project = row.project;
  if (project === null || project === undefined) return [];
  const park = activeParks(store, project).get(card);
  if (park === undefined || park.by === OWNER_NEED_PARK) return [];
  // A person at the shell ("cli") ranks as the operator.
  const refusal = unparkRefusal(
    store,
    override.actor === "cli" ? "operator" : override.actor,
    park,
    project,
  );
  if (refusal !== null) {
    const who = setterRole(store, park) === null ? "only the operator or an EM lifts it" : refusal;
    return [`${card} stays parked (${parkText(park)}); ${who}`];
  }
  store.appendEvent("card.unparked", {
    card,
    project,
    by: override.actor,
    reason: override.reason,
  });
  return [];
}

/** Writes a restart that succeeded: the move, the resume, and the unblock note. */
function recordResumed(
  row: SessionRow,
  req: ResumeRequest,
  deps: LifecycleDeps,
  r: {
    readonly launchedAt: number;
    readonly instruction: ResumeInstruction | null;
    readonly by: string;
    readonly answer: string;
    readonly noted: boolean;
    readonly refreshed: string | null;
    readonly move: Placement | null;
    readonly oldWork: readonly string[];
    readonly restarted: RestartOutcome;
  },
): ResumeOutcome {
  const { cleared, moved } = r.restarted;
  const warnings = [...r.restarted.warnings];
  // `row` holds the merged choice; later resumes read it from the store.
  if (req.choice !== undefined)
    deps.store.setLaunchChoice(row.session_id, {
      ...(row.extra_tools === undefined ? {} : { extra_tools: row.extra_tools }),
      ...(row.launch_model === undefined ? {} : { launch_model: row.launch_model }),
    });
  if (moved !== null && r.move !== null) {
    warnings.push(...recordMove(row, r.move, moved, deps), ...r.oldWork);
    row = deps.store.getSession(row.session_id) ?? row;
  }
  const override = resumeOverride(row, req, deps.store);
  warnings.push(...clearOverriddenHolds(row, req, deps.store));
  // A move starts a new conversation of its own; only a resume in place keeps this one.
  if (req.conversation !== undefined && moved === null)
    deps.store.setConversationId(row.session_id, req.conversation);
  deps.store.markSessionResumed(
    row.session_id,
    resumeSettings(row, r.launchedAt, deps),
    r.instruction ?? undefined,
    override,
    resumeActor(req, r.instruction, deps.store, row.session_id),
  );
  deps.store.resetResumeCount(row.session_id);
  // A person's resume starts the count of refused tick resumes again; the tick clears its own.
  if (req.tickRule === undefined) deps.store.clearResumeBackoff(row.session_id);
  liftNoProgressPark(row, deps.store);
  if (r.noted) recordUnblocked(row, r.by, r.answer, deps.store);
  return { address: sessionAddress(row), warnings: [...lines(r.refreshed), ...warnings], cleared };
}

/** `resumeSession` for a caller that already holds the sessions lock, which is not re-entrant. */
export async function resumeSessionLocked(
  req: ResumeRequest,
  deps: LifecycleDeps,
  pinned?: string,
  manual = false,
  prepared?: { refusal: string | null; warning: string | null },
): Promise<Result<ResumeOutcome, LifecycleError>> {
  const named = resumeRow(req, deps.store, pinned);
  if (named === null) return err({ kind: "not-found", session: req.session });
  const lock = await takeCardLock(named, deps);
  if (!lock.ok) return err({ kind: "lock", detail: lock.error });
  try {
    // Read again under the card lock: an outcome may have landed while the lock was taken.
    const found = deps.store.getSession(named.session_id);
    if (found === null) return err({ kind: "not-found", session: req.session });
    const admission = await prepareResume(found, deps, req.override, prepared);
    if (admission.refusal !== null) return err({ kind: "refused", reason: admission.refusal });
    const settled = await settleRunning(found, req, deps);
    if (!settled.ok) return settled;
    const identity = resumeChoiceRefusal(settled.value, req.choice, deps.store);
    if (identity !== null) return err({ kind: "refused", reason: identity });
    const row = withResumeChoice(settled.value, req.choice);
    const rebuilt = await rebuildWorktree(row, deps);
    if (rebuilt.refusal !== null) return err({ kind: "refused", reason: rebuilt.refusal });
    const host = await chooseHost(row, deps);
    if (!host.ok) return err(refusedFor(host.error));
    const { target } = host.value;
    let { move } = host.value;
    const answer = withNote(req.message ?? DEFAULT_RESUME_MESSAGE, rebuilt);
    const by = resumedBy(req, deps.store);
    const wrapped = unblockNote(row, by, answer, deps.store, deps.clock);
    const noted = wrapped !== answer;
    const instruction = verifiedInstruction(req, row, deps.store);
    const message = resumeDelivery(req, row, deps.store, answer, wrapped, instruction);
    const refreshed = admission.warning;
    const unreviewed = resumeRefusal(row, req, instruction, deps, manual);
    if (unreviewed !== null) return err({ kind: "refused", reason: unreviewed });
    const launchedAt = deps.clock.now();
    const { attempt, sent } = await restartOrNewConversation(row, req, target, message, deps, move);
    move = attempt.move;
    const restarted = attempt.restarted;
    if (!restarted.ok) {
      noteRestartFailure(row, restarted.error, deps.store);
      return restarted;
    }
    // After the move: its push of the card branch changes what stays in the old worktree.
    const oldWork =
      move === null || restarted.value.moved === null
        ? []
        : ((await deps.relocate?.oldWork(row)) ?? []);
    return ok(
      recordResumed(row, sent, deps, {
        launchedAt,
        instruction,
        by,
        answer,
        noted,
        refreshed,
        move,
        oldWork,
        restarted: restarted.value,
      }),
    );
  } finally {
    lock.value?.release();
  }
}

/**
 * Most automatic resumes for a message one session gets. Manual `devd resume` does not
 * count. A TL and an EM have a rate cap instead (`rateCap`). A resume after the process ended by itself is limited apart, to one.
 */
const MAX_AUTO_RESUMES = 3;

/** After a failed machine start, how long automatic resumes leave that machine alone. */
const START_RETRY_MS = 10 * 60_000;

/** True when an automatic resume of `row` would call `ensure` and a recent start of its machine failed. */
function startRecentlyFailed(row: SessionRow, deps: LifecycleDeps): boolean {
  if (deps.ensure === undefined || row.status !== "gone" || row.machine === HQ) return false;
  if (!machineCanStart(deps.machines, row.machine)) return false;
  if (deps.store.getMachinePower(row.machine)?.state === "stopping") return false;
  const newest = deps.store
    .eventsOfKind("machine.start-failed")
    .filter((e) => e.data.machine === row.machine)
    .at(-1);
  return newest !== undefined && deps.clock.now() - newest.at < START_RETRY_MS;
}

type Cause = AutoResumeCause;

/** The warning when an Engineer has used its message resumes, else null. */
function engineerCap(row: SessionRow, address: string): string | null {
  return row.auto_resumes >= MAX_AUTO_RESUMES
    ? `${address} is gone and was resumed automatically ${MAX_AUTO_RESUMES} times, the limit; resume it by hand`
    : null;
}

/** The cap on a message resume: an Engineer's count, which also tells its TL once; else the TL or EM rate. */
function messageCap(row: SessionRow, address: string, deps: LifecycleDeps): string | null {
  if (row.role !== "engineer") return rateCap(row, address, deps);
  const refused = engineerCap(row, address);
  if (refused !== null) tellResumeCap(row, deps.store);
  return refused;
}

const DEFAULT_RATE: ResumeRate = { minGapMinutes: 5, perHour: 6 };

/**
 * The rate cap of a TL or EM. Too soon after the last resume: a warning, no tell, and the
 * next poll tries again. A full hour: a warning, and one tell to the parent for each episode.
 * Null when the session may resume.
 */
function rateCap(row: SessionRow, address: string, deps: LifecycleDeps): string | null {
  const rate =
    deps.resumeRate?.(row.role === "em" || row.role === "operator" ? row.role : "tl") ??
    DEFAULT_RATE;
  const now = deps.clock.now();
  const last = deps.store.lastAutoResumeAt(row.session_id);
  if (last !== null && now - last < rate.minGapMinutes * 60_000)
    return `${address} was resumed automatically less than ${rate.minGapMinutes} minutes ago; devd resumes it on a later poll`;
  const n = deps.store.autoResumesSince(row.session_id, "message", now - HOUR_MS);
  if (n < rate.perHour) return null;
  deps.store.recordResumeRateTell(
    row.session_id,
    parentOf(row, deps.store),
    `session ${row.name} was resumed automatically ${n} times in the last hour, the limit (${rate.perHour} per hour, at least ${rate.minGapMinutes} minutes apart); devd resumes it again when an hour has passed. Resume it now with devd resume ${row.name}.`,
  );
  return `${address} was resumed automatically ${n} times in the last hour, the limit; devd resumes it again when an hour has passed or by hand`;
}

type Env = Readonly<Record<string, string | undefined>>;

type AutoResumed = { readonly resumed: boolean; readonly warnings: string[] };

/** Stops a live session before its automatic resume; returns the exit warning, if any. */
async function stopLive(
  row: SessionRow,
  deps: LifecycleDeps,
): Promise<Result<string | null, string>> {
  const { stopped, took } = await stopRunner(row, deps);
  if (!stopped.ok) return err(`${sessionAddress(row)}: ${describeSessionError(stopped.error)}`);
  return ok(
    await exit(
      row,
      stopReason(stopped.value, "stop"),
      deps,
      undefined,
      undefined,
      undefined,
      undefined,
      took,
    ),
  );
}

/**
 * The machine start of an automatic resume. A failure carries the warnings: none while an
 * earlier failed start of the machine is recent, else one line, with the event written.
 */
async function wakeAuto(
  row: SessionRow,
  live: boolean,
  deps: LifecycleDeps,
): Promise<Result<{ release: () => void }, string[]>> {
  if (startRecentlyFailed(row, deps)) return err([]);
  // A live row on a machine recorded stopped is the stale case; `devd resume` handles it.
  if (live && deps.store.getMachinePower(row.machine)?.state === "stopped")
    return ok({ release: () => {} });
  // An automatic resume reports through its warnings, so the start prints no progress.
  const { report: _report, ...quiet } = deps;
  const woken = await wakeRow(row, quiet, !live);
  if (woken.ok) return woken;
  const { error, fromEnsure, barred } = woken.error;
  if (barred === true)
    deps.store.appendEvent("machine.start-skipped", {
      machine: row.machine,
      session: row.session_id,
      reason: "engineers=false",
    });
  if (!fromEnsure) return err([error]);
  deps.store.appendEvent("machine.start-failed", {
    machine: row.machine,
    session: row.session_id,
    error,
  });
  return err([
    `${sessionAddress(row)} not resumed: machine ${row.machine} could not be started: ${error}`,
  ]);
}

/**
 * Whether the resume starts the card again: the tracker shows it reopened, or its newest
 * landing has no PASS, so a missing worktree and branch are made again at the tip.
 */
async function reopenedForResume(row: SessionRow, deps: LifecycleDeps): Promise<boolean> {
  if ((await deps.reopened?.(row)) ?? false) return true;
  return row.card_id !== null && deps.store.hasUnsettledLanding(row.card_id);
}

/** What `rebuildWorktree` found: the refusal, or null when the resume goes on, and a note for the resume message. */
type Rebuilt = { readonly refusal: string | null; readonly note: string | null };

const proceed = (note: string | null = null): Rebuilt => ({ refusal: null, note });
const refuse = (refusal: string): Rebuilt => ({ refusal, note: null });

/** The resume message with the note of the rebuild after it, when there is one. */
const withNote = (message: string, rebuilt: Rebuilt): string =>
  rebuilt.note === null ? message : `${message} ${rebuilt.note}`;

/**
 * A kept worktree of a reopened card is at the landed commit: it resumes on the tip. One that
 * cannot be rebased stays as it is, and the note says so, with its path.
 */
async function keptToTip(
  row: SessionRow,
  reopened: boolean,
  deps: LifecycleDeps,
  git: GitRunner,
): Promise<string | null> {
  const kept = reopened && row.card_id !== null ? deps.store.getWorktree(row.card_id, HQ) : null;
  if (kept === null) return null;
  const why = await bringToTip(kept, git);
  return why === null
    ? null
    : `The worktree ${kept.path} was not rebased onto the default branch: ${why}.`;
}

/**
 * Makes the missing worktree of a gone Engineer on HQ from its card branch. The refusal is
 * null when the resume can go on. With no branch either, the failure is counted and the TL is
 * asked once.
 */
async function rebuildWorktree(row: SessionRow, deps: LifecycleDeps): Promise<Rebuilt> {
  if (deps.git === undefined || row.role !== "engineer" || row.status !== "gone") return proceed();
  if (row.machine !== HQ) return proceed();
  if (row.verifier === true) {
    // The missing checkout is a `self` remedy: the blocker of the card closes when it is made.
    const blocker = openVerifierBlocker(row, deps.store);
    const made = await recreateVerifierCheckout(row, deps.git, deps.store);
    if (made.ok) {
      if (blocker !== null) deps.store.closeBlocker(blocker, "check passes", "self");
      return proceed();
    }
    noteWorktreeMissing(row, deps.store);
    return refuse(`${sessionAddress(row)} not resumed: ${made.error}`);
  }
  if (row.card_id !== null && deps.store.getWorktree(row.card_id, row.machine)?.retained === true)
    return isDirectory(row.cwd)
      ? proceed()
      : refuse(`retained worktree ${row.cwd} is missing; restore it before resuming`);
  const reopened = await reopenedForResume(row, deps);
  const made = await recreateAll(row, deps.git, deps.store, reopened);
  if (made.ok) return proceed(await keptToTip(row, reopened, deps, deps.git));
  noteWorktreeMissing(row, deps.store);
  deps.store.recordWorktreeGoneTell(
    row.session_id,
    row.project !== null ? `tl:${row.project}` : "owner",
    `session ${row.name} cannot resume: ${made.error}. Run devd stop ${row.name}, or restore the branch and run devd resume ${row.name}.`,
  );
  return refuse(`${sessionAddress(row)} not resumed: ${made.error}`);
}

/** Records a start on another machine; returns its lines and the old worktree's warnings. */
async function noteMove(
  row: SessionRow,
  move: Placement | null,
  moved: Moved | null,
  deps: LifecycleDeps,
): Promise<string[]> {
  if (moved === null || move === null) return [];
  const oldWork = (await deps.relocate?.oldWork(row)) ?? [];
  return [...recordMove(row, move, moved, deps), ...oldWork];
}

/** Where an automatic resume goes: a live session stays; a gone one may move when its machine is full. */
async function autoHost(
  row: SessionRow,
  live: boolean,
  deps: LifecycleDeps,
): Promise<Result<{ target: SessionTarget; move: Placement | null }, string>> {
  if (!live) {
    const host = await chooseHost(row, deps);
    return host.ok ? host : err(host.error.text);
  }
  const target = resumableNoted(row, deps, true);
  return target.ok ? ok({ target: target.value, move: null }) : target;
}

/**
 * `restartWithSlot`, and when a chief of staff's stored conversation file is gone, one more
 * start in a new conversation, which the row then stores. Returns the last result.
 */
async function restartOrFresh(
  row: SessionRow,
  target: SessionTarget,
  message: string,
  env: ResumeRequest["env"],
  deps: LifecycleDeps,
  move: Placement | null,
): Promise<Awaited<ReturnType<typeof restartWithSlot>>> {
  const restarted = await restartWithSlot(row, target, message, env, deps, move);
  if (
    restarted.ok ||
    row.role !== "em" ||
    move !== null ||
    deps.workerResume === true ||
    usesCodexSession(row) ||
    !conversationFileGone(restarted.error)
  )
    return restarted;
  const fresh = crypto.randomUUID();
  const again = await restartWithSlot(row, target, message, env, deps, null, fresh);
  if (again.ok) deps.store.setConversationId(row.session_id, fresh);
  return again;
}

/**
 * Resumes one session without being asked. A live idle session is stopped first, after
 * every check that a resume needs has passed. `wake` is true for a live session that the
 * Stop hook did not mark idle. Returns whether it resumed, and the warnings; a refusal
 * leaves everything as it was.
 */
async function autoResume(
  row: SessionRow,
  cause: Cause,
  firstMessage: string,
  deps: LifecycleDeps,
  env: Env,
  wake = false,
): Promise<AutoResumed> {
  const address = sessionAddress(row);
  const prepared = await prepareResume(row, deps);
  const admission =
    prepared.refusal ?? (cause === "message" && !wake ? messageCap(row, address, deps) : null);
  if (admission !== null) return { resumed: false, warnings: [admission] };
  const live = row.status !== "gone";
  const rebuilt = await rebuildWorktree(row, deps);
  if (rebuilt.refusal !== null) return { resumed: false, warnings: [rebuilt.refusal] };
  const host = await autoHost(row, live, deps);
  if (!host.ok) return { resumed: false, warnings: [`not resumed: ${host.error}`] };
  const { target, move } = host.value;
  const woken = await wakeAuto(row, live, deps);
  if (!woken.ok) return { resumed: false, warnings: woken.error };
  try {
    const warnings: string[] = lines(prepared.warning);
    if (live) {
      const stopped = await stopLive(row, deps);
      if (!stopped.ok) return { resumed: false, warnings: [stopped.error] };
      warnings.push(...lines(stopped.value));
    }
    const refused = (await prepareResume(row, deps, undefined, prepared)).refusal;
    if (refused !== null) return { resumed: false, warnings: [...warnings, refused] };
    const noted = unblockNote(row, "poll", withNote(firstMessage, rebuilt), deps.store, deps.clock);
    const launchedAt = deps.clock.now();
    const restarted = await restartOrFresh(row, target, noted, env, deps, move);
    if (!restarted.ok) {
      noteRestartFailure(row, restarted.error, deps.store);
      return {
        resumed: false,
        warnings: [
          ...warnings,
          `${address} could not be resumed: ${describeLifecycleError(restarted.error)}`,
        ],
      };
    }
    warnings.push(...restarted.value.warnings);
    warnings.push(...(await noteMove(row, move, restarted.value.moved, deps)));
    row = deps.store.getSession(row.session_id) ?? row;
    deps.store.markSessionResumed(
      row.session_id,
      resumeSettings(row, launchedAt, deps),
      undefined,
      undefined,
      { by: "tick", rule: cause },
    );
    deps.store.resetResumeCount(row.session_id);
    deps.store.recordAutoResume(row.session_id, cause);
    if (noted !== firstMessage) recordUnblocked(row, "poll", firstMessage, deps.store);
    return { resumed: true, warnings };
  } finally {
    woken.value.release();
  }
}

/** The session a role address means: the live one, else the latest. */
function addressSession(named: readonly SessionRow[]): SessionRow | null {
  const row = named.find((r) => r.status !== "gone") ?? named.at(-1);
  return row ?? null;
}

type Recovery =
  | {
      readonly kind: "resume";
      readonly cause: Cause;
      readonly message: string;
      /** The pending messages that are not settled, which the wake records. The first prompt carries the settled asks too. */
      readonly messageIds: readonly number[];
    }
  | { readonly kind: "crash-told" };
/** The exits after which an Engineer waits: wall-time and idle for its TL's decision, blocked for the tick cap rule or `devd resume`, stop for `devd resume`. */
const heldEngineerExit: ReadonlySet<string | null> = new Set([
  "wall-time",
  "stop",
  "idle",
  "blocked",
]);

/** Whether the row is an Engineer of a Done card: it has nothing left to resume, even for a later message. */
function doneEngineer(row: SessionRow, store: Store, reopened = false): boolean {
  return (
    row.role === "engineer" && row.card_id !== null && !reopened && store.hasCardDone(row.card_id)
  );
}

/**
 * Whether a gone `row` waits for an explicit `devd resume` or a decision, whatever is pending:
 * an Engineer at a held exit or of a Done card, and a TL or EM that `devd stop` ended.
 */
function heldGone(row: SessionRow, store: Store, reopened: boolean): boolean {
  if (row.role === "engineer")
    return heldEngineerExit.has(row.exit_reason) || doneEngineer(row, store, reopened);
  return (
    (row.role === "tl" || isEmRole(row.role) || row.role === "planner") &&
    row.exit_reason === "stop"
  );
}

/** Whether a live row's pending message may stop and resume it. A live TL or EM gets its messages from its wait or a pointer, so only a stalled one is stopped. */
function liveWakes(row: SessionRow, stalled: boolean): boolean {
  const own = row.role === "tl" || isEmRole(row.role);
  return stalled || (!own && row.idle_since !== null);
}

/**
 * Why and how to resume `row` without being asked, or null when it needs nothing.
 * `stalled` is true when a live session with no `idle_since` is provably waiting with an old
 * message (see `isStalled`); the caller reads that, so this does no I/O.
 */
/** For the EM: whether it pushes each pending owner row, by the owner's quiet hours. */
function emOwnerPush(row: SessionRow, deps: LifecycleDeps): OwnerPush | undefined {
  return row.role === "em"
    ? ownerPushOf(deps.store, deps.config ?? {}, deps.clock.now())
    : undefined;
}

/** The entries of the stored verdict that have `verdict`, as lines for a message. */
export function entryLines(
  store: Store,
  card: string,
  commit: string,
  verdict: "FAIL" | "CANNOT_JUDGE",
  waived: ReadonlyMap<number, string> = new Map(),
): string[] {
  const row = store.getPmvVerdict(card, commit);
  if (row === null) return [];
  const open = new Set(failedCriteria(row.criteria) ?? []);
  try {
    const list: unknown = JSON.parse(row.criteria);
    return (Array.isArray(list) ? list : [])
      .filter(
        (c) =>
          c?.verdict === verdict && typeof c?.n === "number" && open.has(c.n) && !waived.has(c.n),
      )
      .map((c) => `- criterion ${c.n}: ${String(c.evidence ?? "no evidence").trim()}`);
  } catch {
    return [];
  }
}

/** The failed criteria and the order to fix them: one text for the send-back and for a resume for a message. */
export function failureText(head: string, lines: readonly string[]): string {
  return (
    `${head} These criteria failed after landing:\n${lines.join("\n")}\n` +
    "Fix them in this worktree, then run devd verify, devd review and devd ship again. " +
    "Each new landing gets a new verifier round."
  );
}

/**
 * The start of a resume for a message of a stopped Engineer, or null. It holds the failed
 * criteria of the landed commit when its newest verdict is FAIL, no send-back was made for the
 * commit, no reopen is newer than the verdict, and a criterion with no waiver in force is left.
 */
function failedCheckNotice(store: Store, card: string): string | null {
  const commit = store.landingCommit(CardId.parse(card));
  if (commit === null) return null;
  const verdict = store.getPmvVerdict(card, commit);
  if (verdict?.verdict !== "FAIL") return null;
  if (store.landedEventsOfKind(card, "verify.sent-back").some((e) => e.data.commit === commit))
    return null;
  if (store.cardEventsOfKind(card, "verify.reopened").some((e) => e.at > verdict.at)) return null;
  const lines = entryLines(store, card, commit, "FAIL", waivedReasons(store, card, commit));
  if (lines.length === 0) return null;
  return failureText(`devd verifier: ${card} failed at ${commit.slice(0, 12)}.`, lines);
}

/** The text of a resume for a message. A stopped Engineer learns of a failed live check in it: the send-back waits for the session to be gone. */
function messageText(
  row: SessionRow,
  store: Store,
  all: Parameters<typeof deliveryText>[0],
  ownerPush: OwnerPush | undefined,
): string {
  const engineer = row.role === "engineer";
  const text = deliveryText(
    all,
    engineer ? null : undefined,
    ownerPush,
    engineer ? "after-action" : "at-wake",
  );
  const notice =
    engineer && row.status === "gone" && row.card_id !== null
      ? failedCheckNotice(store, row.card_id)
      : null;
  return notice === null ? text : `${notice}\n\n${text}`;
}

function recoveryOf(
  row: SessionRow,
  store: Store,
  stalled: boolean,
  reopened: boolean,
  ownerPush?: OwnerPush,
  config: Partial<Config> = {},
  now = 0,
): Recovery | null {
  const all = store.pendingMessages(ownedBy(row), { openRecentOwner: true });
  const pending = all.filter((m) => !isSettled(row, m, store));
  // The resume text lists every pending message. Engineers acknowledge each ID after acting.
  // Only a due message wakes a live session, and only a
  // message that wakes at once starts a gone one; a later message waits for that start.
  const delivery: Recovery = {
    kind: "resume",
    cause: "message",
    message: messageText(row, store, all, ownerPush),
    messageIds: pending.map((m) => m.id),
  };
  if (row.status !== "gone")
    return liveWakes(row, stalled) && dueMessages(pending, config, now).length > 0
      ? delivery
      : null;
  // An Engineer at its limit waits for its TL's decision; a stopped TL or EM waits for `devd resume`.
  if (heldGone(row, store, reopened)) return null;
  if (pending.some((m) => startsSession(m, config))) return delivery;
  // `devd tick` owns the crash resume of an Engineer, on every machine.
  if (row.exit_reason === null && row.role === "engineer") return null;
  if (row.exit_reason !== null) return null;
  if (row.card_id !== null && !reopened && store.hasCardDone(row.card_id)) return null;
  if (store.crashResumes(row.session_id) === 0)
    return {
      kind: "resume",
      cause: "crash",
      message: DEFAULT_RESUME_MESSAGE,
      messageIds: [],
    };
  return { kind: "crash-told" };
}

/**
 * True when devd resumes the gone `row` by itself for its pending messages: the recovery's own
 * test, plus the holds the tick applies around it (a stopped TL, a given-up session, an
 * Engineer whose card is not open), so a send can tell a message that will be delivered from
 * one that is held.
 */
export function resumesForMessages(
  row: SessionRow,
  store: Store,
  config: Partial<Config> = {},
): boolean {
  const found = recoveryOf(row, store, false, false, undefined, config);
  if (found === null || found.kind !== "resume") return false;
  if (projectStopHolds(row, store) || store.resumeGaveUp(row.session_id)) return false;
  if (row.role !== "engineer" || row.card_id === null) return true;
  return readCardState(row.card_id, { store }, []) === "open";
}

/**
 * Whether a live TL, EM or Engineer that the Stop hook did not mark idle should be woken: its oldest
 * pending message is at least `WAKE_AFTER_S` old, and the machine shows it is waiting. That
 * takes both: its tmux pane has shown no output for `WAKE_AFTER_S`, and no tool the CLI
 * started is running. Where the process list cannot be read, it counts as waiting after
 * `TOOL_UNREADABLE_QUIET_S` of quiet. Then `wakeAllowed` has the last word. A pane that
 * cannot be read gives false and one warning; nothing is read for a session that cannot
 * qualify.
 */
async function isStalled(
  row: SessionRow,
  deps: LifecycleDeps,
  warnings: string[],
): Promise<boolean> {
  if (row.status === "gone" || row.idle_since !== null) return false;
  if (row.role !== "tl" && !isEmRole(row.role) && row.role !== "engineer") return false;
  const oldest = dueMessages(
    deps.store
      .pendingMessages(ownedBy(row), { openRecentOwner: true })
      .filter((m) => !isSettled(row, m, deps.store)),
    deps.config ?? {},
    deps.clock.now(),
  ).reduce<number | null>(
    (min, m) => (min === null || m.created_at < min ? m.created_at : min),
    null,
  );
  if (oldest === null || deps.clock.now() - oldest < WAKE_AFTER_S * 1000) return false;
  const pane = await runnerOf(row, deps).activity(refOf(row));
  if (!pane.ok) {
    warnings.push(`${sessionAddress(row)}: ${describeSessionError(pane.error)}`);
    return false;
  }
  const { quiet_s, tool_running } = pane.value;
  if (quiet_s < WAKE_AFTER_S) return false;
  const waiting = tool_running === null ? quiet_s >= TOOL_UNREADABLE_QUIET_S : !tool_running;
  return waiting && wakeAllowed(row, deps.store, deps.clock);
}

/** Tells the session's TL once; a TL's parent (the EM when one runs, else the owner) is told instead. The owner is told for the EM and for an Engineer with no project. */
function tellCrash(row: SessionRow, store: Store): void {
  const to =
    row.role === "engineer" && row.project !== null
      ? `tl:${row.project}`
      : row.role === "tl"
        ? parentOf(row, store)
        : "owner";
  store.recordCrashTell(
    row.session_id,
    to,
    `session ${row.name} ended with no reason a second time; devd resumed it once and will not again. Run devd resume ${row.name} or devd stop ${row.name}.`,
  );
}

/** Tells the Engineer's TL once that it used its automatic resumes; an Engineer with no project tells the owner. */
function tellResumeCap(row: SessionRow, store: Store): void {
  store.recordResumeCapTell(
    row.session_id,
    row.project !== null ? `tl:${row.project}` : "owner",
    `session ${row.name} used its ${MAX_AUTO_RESUMES} automatic resumes; devd will not resume it again for a message. Run devd resume ${row.name} or devd stop ${row.name}.`,
  );
}

/** Recorded when Enter succeeds or its in-flight result becomes uncertain. */
export const POINTER_PUSHED = "message.pointer-pushed";

/** Addresses whose messages a session's pointers cover: the EM also reads the owner's. */
/**
 * Whether message `m` gets a typed pointer in `row`'s pane. With the operator split on, the em
 * pane is no delivery path for devd: every devd message waits in the store for `devd inbox`, and
 * only a line the owner typed reaches the pane. The audit loop wakes it with `wakeChiefOfStaff`.
 */
export function pointsToPane(row: SessionRow, m: MessageRow, operatorOn: boolean): boolean {
  if (!operatorOn || row.role !== "em") return true;
  return m.from_addr === "owner";
}

/** The one line that devd types into the em pane while the operator split is on. */
export const AUDIT_LOOP_LINE = "audit loop";

/**
 * The one devd function that types into the em pane while the operator split is on: the wake of
 * the audit loop. It types `audit loop` and nothing else; an incident is stored, never typed.
 * Returns why it did not type, or null.
 */
export async function wakeChiefOfStaff(
  row: SessionRow,
  deps: Pick<LifecycleDeps, "typeInto">,
): Promise<string | null> {
  if (row.role !== "em" || row.status === "gone") return "no live em session";
  if (deps.typeInto === undefined) return "no pane to type into";
  return await deps.typeInto(row, AUDIT_LOOP_LINE);
}

/**
 * Starts the gone chief of staff again with `message` as its first prompt. It has no resume cap:
 * the cap of `MAX_AUTO_RESUMES` belongs to the other roles. The caller holds the sessions lock.
 */
export async function restartChiefOfStaff(
  row: SessionRow,
  message: string,
  deps: LifecycleDeps,
  env: Env,
): Promise<AutoResumed> {
  const prepared = await prepareResume(row, deps);
  if (prepared.refusal !== null) return { resumed: false, warnings: [prepared.refusal] };
  return await autoResume(row, "crash", message, deps, env, true);
}

function pointerAddrs(row: SessionRow): string[] {
  return row.role === "em" ? [row.name, row.session_id, "owner"] : ownedBy(row);
}

/**
 * The unacked messages a session gets pointers for. The owner has no session, so the EM
 * takes the messages to `owner`, its own summaries too: storing one does not show it in the
 * owner's chat. devd's notices about this session are left out (a pointer for one would raise
 * another).
 */
function pendingFor(row: SessionRow, store: Store): MessageRow[] {
  const rows = store.pendingMessages(pointerAddrs(row), { openRecentOwner: true });
  // Only a message to the owner needs the pointer read, so a session with none skips it.
  const pointed = new Set(
    rows.some((m) => m.to_addr === "owner")
      ? store.pointers(pointerAddrs(row)).map((p) => p.message)
      : [],
  );
  const seen = new Set<number>();
  return rows.filter((m) => {
    if (seen.has(m.id)) return false;
    if (m.to_addr === "owner" && (m.from_addr === "devd" || pointed.has(m.id))) return false;
    seen.add(m.id);
    return true;
  });
}

/**
 * A pointer is a receipt, not an ack: a pending message gets another one once the spacing allows,
 * up to MAX_POINTERS_PER_MESSAGE; after that it stays pending and its parent is told once.
 * Returns the message the next pointer names, the oldest one with fewer pointers than the bound,
 * or null when no pointer is due now.
 */
function pointerTarget(
  row: SessionRow,
  pending: readonly MessageRow[],
  deps: LifecycleDeps,
): { target: MessageRow; staged?: { message: number; text: string } | undefined } | null {
  if (pending.length === 0) return null;
  const pointers = deps.store.pointers(pointerAddrs(row));
  const open: MessageRow[] = [];
  for (const m of pending)
    if (pointerAttempts(m.id, pointers) >= MAX_POINTERS_PER_MESSAGE)
      tellPointerExhausted(row, m.id, deps.store);
    else open.push(m);
  if (open.length === 0 || !pointerAllowed(pointers, new Set(pending.map((m) => m.id)), deps.clock))
    return null;
  return {
    target: open.reduce((a, b) => (b.id < a.id ? b : a)),
    staged:
      row.role === "engineer"
        ? deps.store.latestAutomaticPointer(
            row.session_id,
            open.map((m) => m.id),
          )
        : undefined,
  };
}

/** The pending messages a pointer names, and those of them that are due: only a due one wakes the session. */
function pointerWork(
  row: SessionRow,
  deps: LifecycleDeps,
): { pending: MessageRow[]; due: MessageRow[] } {
  const pending = pendingFor(row, deps.store).filter(
    (m) =>
      pointsToPane(row, m, deps.store.operatorOn) &&
      !isSettled(row, m, deps.store) &&
      !deps.store.isAnsweredAndPointed(m.id) &&
      // The decider is deciding this ask: the tech lead is told only if it does not settle it.
      !(m.type === "ask" && deciderHolds(deps.store, m.id, deps.clock.now())),
  );
  return { pending, due: dueMessages(pending, deps.config ?? {}, deps.clock.now()) };
}

function pointerSubmission(store: Store, row: SessionRow) {
  let submitted = false;
  return (message: number, pointer: string) => () => {
    if (submitted) return;
    store.appendEvent(POINTER_PUSHED, {
      message,
      ...(row.role === "engineer" ? { session: row.session_id, pointer } : {}),
    });
    submitted = true;
  };
}

function stagedRetry(
  staged: { message: number; text: string } | undefined,
  mark: ReturnType<typeof pointerSubmission>,
): StagedPointerRetry | undefined {
  return staged === undefined
    ? undefined
    : {
        text: staged.text,
        onSubmitted: mark(staged.message, staged.text),
      };
}

/** Types one pointer into a ready pane under the caller's sessions lock. */
async function typeBackstop(
  row: SessionRow,
  deps: LifecycleDeps,
  warnings: string[],
): Promise<boolean> {
  const { typeInto, waitsDir } = deps;
  if (typeInto === undefined || waitsDir === undefined) return false;
  if (row.status === "gone") return false;
  if (await isStalled(row, deps, warnings)) return false;
  // Explicit inbox --wait is a pull reader; it needs no automatic pointer.
  if (waitRunning(waitsDir, row.session_id)) return true;
  const { pending, due } = pointerWork(row, deps);
  if (due.length === 0) return false;
  const selection = pointerTarget(row, due, deps);
  if (selection === null) return true;
  // Without an idle event this is a best-effort probe; a working pane refusing it is ordinary.
  const probeWarnings = row.idle_since === null ? [] : warnings;
  const pane = await runnerOf(row, deps).activity(refOf(row));
  if (!pane.ok) {
    probeWarnings.push(`${sessionAddress(row)}: ${describeSessionError(pane.error)}`);
    return true;
  }
  const current = deps.store.getSession(row.session_id);
  if (
    current === null ||
    current.status === "gone" ||
    current.status === "unreachable" ||
    current.stopping_since !== null
  )
    return true;
  // Stop hooks can be missed. The current pane, checked again before Enter, decides readiness.
  const pointer = wakePointer(pending, deps.store);
  const mark = pointerSubmission(deps.store, current);
  const markSubmitted = mark(selection.target.id, pointer);
  const refused = await typeInto(
    current,
    pointer,
    markSubmitted,
    stagedRetry(selection.staged, mark),
  );
  if (refused !== null) {
    probeWarnings.push(`${sessionAddress(current)}: ${refused}`);
    // The draft notice names the newest pending message, as before.
    if (refused.startsWith(DRAFT_REFUSAL))
      tellDraftRefusal(current, pending.reduce((a, b) => (b.id > a.id ? b : a)).id, deps.store);
  } else markSubmitted();
  return true;
}

/** For a live session with no `idle_since`: reads the pane and tells the parent once if a draft holds a pending message. Writes nothing. */
async function tellUnknownIdleDraft(row: SessionRow, deps: LifecycleDeps): Promise<void> {
  const pending = deps.store
    .pendingMessages(ownedBy(row))
    .filter((m) => !isSettled(row, m, deps.store) && !deps.store.isAnsweredAndPointed(m.id));
  if (pending.length === 0) return;
  let text: string;
  try {
    const pane = await runnerOf(row, deps).pane(refOf(row), 40, { styled: true });
    // A failed read is silent: the session is not known idle, and the stall check warns on its own.
    if (!pane.ok) return;
    text = pane.value;
  } catch {
    return;
  }
  if (!paneHoldsDraft(paneForTyping(text, row.launch_runner ?? row.runtime))) return;
  const newest = pending.reduce((a, b) => (b.id > a.id ? b : a));
  tellDraftRefusal(row, newest.id, deps.store);
}

/** The start of the refusal text `typeInto` gives when the input box holds an unsent draft. */
const DRAFT_REFUSAL = "prompt holds a draft";

/** Recorded when the parent was told that a draft kept a pointer from being typed. */
const DRAFT_TOLD = "message.draft-told";

/** Recorded when the parent was told that a message had its last automatic pointer and is still unacked. */
const POINTER_EXHAUSTED = "message.pointer-exhausted";

/** Tells the parent once for each message that had all its pointers and is still unacked. The message stays pending. */
function tellPointerExhausted(row: SessionRow, messageId: number, store: Store): void {
  if (store.eventsOfKind(POINTER_EXHAUSTED).some((e) => e.data.message === messageId)) return;
  const to =
    row.role === "engineer" && row.project !== null ? `tl:${row.project}` : parentOf(row, store);
  store.addMessageWithEvent(
    {
      kind: to.startsWith("tl:") ? "pointer-exhausted-lead" : "pointer-exhausted-em",
      type: "message",
      from: "devd",
      to,
      text: `session ${row.name} has not acked message ${messageId} after ${MAX_POINTERS_PER_MESSAGE} pointers. devd will push no more for it; it stays in the inbox. Check it with devd sessions; resume it with devd resume ${row.name} or end it with devd stop ${row.name}.`,
    },
    { kind: POINTER_EXHAUSTED, data: { message: messageId } },
  );
}

/** Tells the parent once for each newest message id that a draft kept the pointer out. The draft is never touched. */
function tellDraftRefusal(row: SessionRow, messageId: number, store: Store): void {
  if (store.eventsOfKind(DRAFT_TOLD).some((e) => e.data.message === messageId)) return;
  const to =
    row.role === "engineer" && row.project !== null ? `tl:${row.project}` : parentOf(row, store);
  store.addMessageWithEvent(
    {
      kind: to.startsWith("tl:") ? "draft-refused-lead" : "draft-refused-em",
      type: "message",
      from: "devd",
      to,
      text: `session ${row.name} is idle with an unsent draft in its input box, so devd did not type the pointer for message ${messageId}. devd will not erase or submit the draft. Check it with devd sessions; resume it with devd resume ${row.name} or end it with devd stop ${row.name}.`,
    },
    { kind: DRAFT_TOLD, data: { message: messageId } },
  );
}

/**
 * The ids of the pending messages that settling may ack. The pointers are read only when a
 * message waits and the card is not settled: a visit with no waiting message is the common one,
 * and the pointer read is the costliest part of it.
 */
function settleIds(row: SessionRow, store: Store, settled: boolean): number[] {
  const waiting = store.pendingMessages(ownedBy(row));
  const pointers = settled || waiting.length === 0 ? [] : store.pointers(ownedBy(row));
  return waiting.filter((m) => settled || pointerAttempts(m.id, pointers) === 0).map((m) => m.id);
}

/** Recovers one session if it needs it; returns the warnings. */
async function settleDoneEngineer(
  row: SessionRow,
  deps: LifecycleDeps,
  warnings: string[],
  reads: CardReads,
  stalled: () => Promise<boolean>,
): Promise<boolean> {
  const { store } = deps;
  if (row.role !== "engineer" || row.card_id === null) return false;
  const settled =
    row.status === "gone" &&
    doneEngineer(row, store) &&
    cardState(row.card_id, deps, warnings, reads) === "over";
  // A message that a pointer already offered is not settled here, as before; a Done card's
  // session settles every message. This is about closing a card, not about waking the session.
  const ids = settleIds(row, store, settled);
  // Recovery acts on an Engineer only for a pending message (see `recoveryOf`), so with none
  // the card state is not read. The crash resume of a gone Engineer is guarded in the tick.
  if (!settled && ids.length === 0) return false;
  // A gone Engineer at a held exit (stop, wall-time, idle or blocked) is not recovered, so its
  // messages are not settled here.
  if (row.status === "gone" && heldEngineerExit.has(row.exit_reason)) return false;
  const state = settled ? "over" : cardState(row.card_id, deps, warnings, reads);
  if (state === "open") return false;
  if (state === "landed")
    noteAdmissionRefusal(store, row, admit("resume", row, deps) ?? "card has landed");
  if (row.status !== "gone" && (await keepsMessages(row, state, stalled))) return false;
  // An unknown card keeps its messages; they are delivered once the cache holds its row.
  if (state === "over" && ids.length > 0) store.ackMessages(ids, ownedBy(row));
  return true;
}

/**
 * Whether recovery leaves the messages of a live Engineer for the pointer backstop. A working
 * Engineer that is not stalled reads them itself. An idle one of a landed card gets its pointer:
 * a landing refuses a restart, not a pointer.
 */
async function keepsMessages(
  row: SessionRow,
  state: CardState,
  stalled: () => Promise<boolean>,
): Promise<boolean> {
  if (row.idle_since !== null) return state === "landed";
  return !(await stalled());
}

/** What one pass has read of the cards: the state of each card, read at its first check. */
export type CardReads = {
  readonly states: Map<string, CardState>;
};

export function newCardReads(): CardReads {
  return { states: new Map() };
}

/** The card's state, read once per pass: over (Done, Canceled or pmv-held), open, or unknown. No network call. */
function cardState(
  card: string,
  deps: Pick<LifecycleDeps, "store">,
  warnings: string[],
  reads: CardReads,
): CardState {
  const known = reads.states.get(card);
  if (known !== undefined) return known;
  const state = readCardState(card, deps, warnings);
  reads.states.set(card, state);
  return state;
}

/**
 * For the tick's own resumes (crash, cap, rebase): true when the Engineer's card is
 * terminal, held or unknown, so the tick must not resume it; `warnings` gets the unknown-card note. The pending messages of a
 * terminal or held card are acked, as recovery does.
 */
export function engineerCardHolds(
  row: SessionRow,
  deps: Pick<LifecycleDeps, "store" | "config">,
  reads: CardReads,
  warnings: string[],
  /** A released hold resumes an Engineer that ended its turn with the card In Review. */
  inReviewOk = false,
): boolean {
  if (row.role !== "engineer" || row.card_id === null) return false;
  const state = cardState(row.card_id, deps, warnings, reads);
  // An Engineer ends its turn on purpose with the card In Review: a message still reaches it
  // through the ask path, but the tick does not resume it.
  if (state === "open") {
    if (row.verifier === true || inReviewOk) return false;
    return deps.store.cardStage(row.card_id) === "in_review";
  }
  // A verifier runs on a landed card by design: only a finished card holds it.
  if (state === "landed" && row.verifier === true) return false;
  if (state === "landed")
    noteAdmissionRefusal(deps.store, row, admit("resume", row, deps) ?? "card has landed");
  if (state === "over") {
    const ids = deps.store.pendingMessages(ownedBy(row)).map((m) => m.id);
    if (ids.length > 0) deps.store.ackMessages(ids, ownedBy(row));
  }
  return true;
}

/** Records a wake. Engineers acknowledge their own messages after handling them. */
function afterWake(
  row: SessionRow,
  recovery: Extract<Recovery, { kind: "resume" }>,
  stalled: boolean,
  store: Store,
): void {
  if (stalled) store.recordWake(row.session_id, recovery.messageIds);
  if (row.role !== "engineer" && recovery.cause === "message" && recovery.messageIds.length > 0)
    store.ackMessages(recovery.messageIds, ownedBy(row));
}

/** The resume half of recovery: crash notice, or an automatic resume of a gone or stalled session. */
async function resumeStalled(
  row: SessionRow,
  deps: LifecycleDeps,
  env: Env,
  warnings: string[],
  isStalledOnce: () => Promise<boolean>,
): Promise<string[]> {
  const stalled = await isStalledOnce();
  const lock = await takeCardLock(row, deps);
  if (!lock.ok)
    return [...warnings, `${row.name}: resume waits for an outcome of its card: ${lock.error}`];
  try {
    const latest = deps.store.getSession(row.session_id);
    if (latest === null || latest.stopping_since !== null) return warnings;
    row = latest;
    // Unknown idle and not stalled: nothing is typed, but a draft that holds a message is told once.
    if (!stalled && row.status !== "gone" && row.idle_since === null)
      if (deps.waitsDir === undefined || !waitRunning(deps.waitsDir, row.session_id))
        await tellUnknownIdleDraft(row, deps);
    // A card with an old done record that the tracker shows open again is not Done.
    const reopened =
      row.role === "engineer" &&
      row.card_id !== null &&
      deps.store.hasCardDone(row.card_id) &&
      cardState(row.card_id, deps, warnings, newCardReads()) === "open";
    const recovery = recoveryOf(
      row,
      deps.store,
      stalled,
      reopened,
      emOwnerPush(row, deps),
      deps.config ?? {},
      deps.clock.now(),
    );
    if (recovery === null) return warnings;
    if (recovery.kind === "crash-told") {
      tellCrash(row, deps.store);
      return warnings;
    }
    if (!autoResumeAllowed(row, deps.store)) return warnings;
    const res = await autoResume(row, recovery.cause, recovery.message, deps, env, stalled);
    if (res.resumed) afterWake(row, recovery, stalled, deps.store);
    return [...warnings, ...res.warnings];
  } finally {
    lock.value?.release();
  }
}

async function recoverOne(
  row: SessionRow,
  deps: LifecycleDeps,
  env: Env,
  deliverOnly = false,
  reads: CardReads = newCardReads(),
): Promise<string[]> {
  const warnings: string[] = [];
  const current = deps.store.getSession(row.session_id);
  if (current === null || current.status === "unreachable" || current.stopping_since !== null)
    return warnings;
  row = current;
  // A running session that waits for its provider's usage limit to reset is left alone: no
  // pointer, no stop, no resume. The end of the hold queues one message that goes on.
  if (leftForLimit(deps, row)) return warnings;
  // One stall reading serves both the card guard and the resume below, so they cannot disagree.
  let reading: Promise<boolean> | null = null;
  const stalledOnce = () => {
    reading ??= isStalled(row, deps, warnings);
    return reading;
  };
  // A stopped TL holds its Engineers, so a held or Canceled card's messages stay unread; a Done
  // card's session is still settled, as before.
  if (
    projectStopHolds(row, deps.store) &&
    !(row.status === "gone" && doneEngineer(row, deps.store))
  )
    return warnings;
  if (await settleDoneEngineer(row, deps, warnings, reads, stalledOnce)) return warnings;
  if (projectStopHolds(row, deps.store)) return warnings;
  const typed = await typeBackstop(row, deps, warnings);
  // Delivery only: a pointer was typed or none was due; nothing is started or resumed.
  if (typed || deliverOnly) return warnings;
  // Its worker holds no record: a start of the home machine would only end in "unknown". The
  // tick's normal spawn places the card, so nothing here starts the machine.
  if (unknownToWorker(row)) return warnings;
  return resumeStalled(row, deps, env, warnings, stalledOnce);
}

/**
 * An ended session with an exit reason and no waiting message at any address it owns: recovery
 * can change nothing for it. The EM also reads rows to the owner, so it is never left out.
 */
function idleEnded(row: SessionRow, waiting: ReadonlySet<string>): boolean {
  return (
    row.status === "gone" &&
    row.state === "ended" &&
    row.exit_reason !== null &&
    row.role !== "em" &&
    !ownedBy(row).some((a) => waiting.has(a))
  );
}

/** Whether a sweep of all addresses leaves `row` out: the caller skips it, or it is `idleEnded`. */
function leftOut(
  row: SessionRow,
  skip: ReadonlySet<string>,
  waiting: ReadonlySet<string> | null,
): boolean {
  return skip.has(row.session_id) || (waiting !== null && idleEnded(row, waiting));
}

/**
 * Starts the sessions that need no one to type: a gone session with a pending message,
 * an idle live session with one (a TL or EM that the machine shows to be waiting, with an
 * old message, counts as idle even when the Stop hook never said so; see `isStalled`), and a
 * session whose process died, once. A role address is
 * reused over time, so each address resolves to one session (the live one, else the
 * latest) and older rows are never recovered. `only` limits this to one role address or
 * session id. The caller holds the sessions lock. Returns the warnings.
 */
export async function recoverSessionsLocked(
  deps: LifecycleDeps,
  env: Env = {},
  only: string | null = null,
  canContinue: () => boolean = () => true,
  skip: ReadonlySet<string> = new Set(),
  deliverOnly = false,
  report: (addresses: number, visited: number) => void = () => {},
): Promise<string[]> {
  if (deps.recoverSessions === false) return [];
  const warnings: string[] = [];
  // The card states read in this pass, so each card is read once.
  const reads = newCardReads();
  const rows = deps.store.listSessions();
  const byName = new Map<string, SessionRow[]>();
  for (const row of rows) {
    const address = addressOf(row);
    const named = byName.get(address) ?? [];
    named.push(row);
    byName.set(address, named);
  }
  // A sweep of all addresses leaves out the ended sessions that `idleEnded` names.
  const waiting = only === null ? deps.store.addressesWithPending() : null;
  let visited = 0;
  for (const [name, named] of byName) {
    if (!canContinue()) break;
    if (only !== null && name !== only && !named.some((r) => r.session_id === only)) continue;
    const row = addressSession(named);
    if (row === null || leftOut(row, skip, waiting)) continue;
    visited++;
    warnings.push(...(await recoverOne(row, deps, env, deliverOnly, reads)));
  }
  if (only === null) report(byName.size, visited);
  return warnings;
}

/** Recovers the sessions that a message for `address` needs; takes the sessions lock. */
export async function recoverFor(
  address: string,
  deps: LifecycleDeps,
  env: Env,
): Promise<string[]> {
  if (deps.recoverSessions === false) return [];
  const lock = await sessionsLock(deps);
  if (!lock.ok) return [`not resumed: another devd session command is running: ${lock.error}`];
  try {
    return await recoverSessionsLocked(deps, env, address);
  } finally {
    lock.value.release();
  }
}

/** A row whose launch is not yet recorded: a remote start awaiting its worker, or a young local one. */
function launching(row: SessionRow, deps: Pick<LifecycleDeps, "clock">): boolean {
  return isPendingRemoteStart(row) || isStartingLocally(row, deps.clock.now());
}

/**
 * Brings one live session's row up to date; returns a warning or null. `current` turns
 * false when its machine's check was given up, so a late answer then writes nothing.
 */
async function refreshOne(
  row: SessionRow,
  deps: LifecycleDeps,
  current: () => boolean = () => true,
  confirmed: () => void = () => {},
): Promise<string | null> {
  if (launching(row, deps)) return null;
  const runner = runnerOf(row, deps);
  const status = await runner.status(statusRefOf(row));
  if (!current()) return null;
  if (!status.ok) return `${labelOf(row)}: ${describeSessionError(status.error)}`;
  if (status.value === "stopped") {
    const read = await unitCheck(row, deps, "refreshOne");
    if (!current()) return null;
    if (read !== "absent") return exitHeldWarning(row, read);
    const restarted = await restartedSince(row, deps);
    const warning = await exit(row, null, deps);
    if (restarted) markRestarted(row, deps);
    return warning;
  }
  if (status.value === "no-pane") {
    // The unit is active but its tmux session is gone: the process is dead. Stop the unit, then record a crash.
    const stopped = await runner.stop(refOf(row));
    if (!current()) return null;
    if (!stopped.ok) return `${labelOf(row)}: ${describeSessionError(stopped.error)}`;
    return exit(row, null, deps, "crash");
  }
  confirmed();
  return null;
}

/** The boot time in epoch ms from the text of /proc/uptime read at `now`, or null when it is not a number. */
export function bootFromUptime(text: string, now: number): number | null {
  const up = Number.parseFloat(text.split(" ")[0] ?? "");
  return Number.isFinite(up) ? now - up * 1000 : null;
}

/** HQ's own boot time in epoch ms, or null when its uptime cannot be read. */
export function localBootMs(clock: Clock): number | null {
  try {
    return bootFromUptime(readFileSync("/proc/uptime", "utf8"), clock.now());
  } catch {
    return null;
  }
}

/** True when the machine of `row` booted after the row's last activity. */
async function restartedSince(row: SessionRow, deps: LifecycleDeps): Promise<boolean> {
  const boot =
    deps.bootMs !== undefined
      ? await deps.bootMs(row.machine)
      : row.machine === HQ
        ? localBootMs(deps.clock)
        : null;
  if (boot === null) return false;
  const last = Math.max(
    row.last_activity_at ?? 0,
    row.idle_since ?? 0,
    row.resumed_at ?? 0,
    row.started_at,
  );
  return boot > last;
}

/** Records why a gone session ended with no exit reason: its machine restarted. */
function markRestarted(row: SessionRow, deps: LifecycleDeps): void {
  deps.store.appendEvent("session.machine-restarted", {
    session: row.session_id,
    machine: row.machine,
    card: row.card_id,
    since: row.resumed_at ?? row.started_at,
  });
}

type MachineCheck = {
  readonly warnings: string[];
  readonly unreachable: boolean;
  /** The rows whose status was read; their usage is read after the status deadline. */
  readonly measured: readonly SessionRow[];
};

/**
 * Checks the live sessions of one machine. A machine with no live session is never read.
 * The power read comes first: a machine reported stopped gets no ssh call.
 */
async function checkMachine(
  machine: string,
  rows: readonly SessionRow[],
  pass: ReturnType<Reach["begin"]> | null,
  deps: LifecycleDeps,
  current: () => boolean,
  confirmed: Set<string>,
): Promise<MachineCheck> {
  if (pass !== null && machine !== HQ) {
    const reading = await pass.read(machine);
    if (reading.state === "stopped")
      return { warnings: [`machine ${machine} is stopped`], unreachable: true, measured: [] };
  }
  const warnings: string[] = [];
  const measured: SessionRow[] = [];
  for (const row of rows) {
    if (!current()) break;
    // A late call for this one row is its warning; the next row is still checked.
    const warning = await refreshOne(row, deps, current, () => {
      confirmed.add(row.session_id);
      measured.push(row);
    }).catch((e: unknown) => {
      if (!isDeferral(e)) throw e;
      return `${labelOf(row)}: ${e.message}`;
    });
    if (warning !== null) warnings.push(warning);
  }
  // The usage reads come after the status deadline, with a deadline of their own.
  return { warnings, unreachable: false, measured };
}

/** The running rows of a machine whose status this refresh could not read. */
function uncheckedOf(
  rows: readonly SessionRow[],
  result: MachineCheck | null,
  deps: LifecycleDeps,
  confirmed: ReadonlySet<string>,
): string[] {
  return rows
    .filter((row) => deps.store.getSession(row.session_id)?.status === "running")
    .filter((row) => !confirmed.has(row.session_id))
    .filter(
      (row) =>
        result === null ||
        result.unreachable ||
        result.warnings.some((w) => w.startsWith(`${labelOf(row)}:`)),
    )
    .map((row) => row.session_id);
}

type MachinesRefreshed = {
  readonly warnings: string[];
  readonly unreachable: string[];
  /** The worker machines that were checked and answered. */
  readonly answered: string[];
  readonly unchecked: string[];
};

/**
 * Checks all machines at once. Each remote machine's status reads have a deadline; HQ's own
 * have none. The usage reads of every machine, HQ too, have a deadline of their own.
 */
async function refreshMachines(deps: LifecycleDeps): Promise<MachinesRefreshed> {
  const byMachine = new Map<string, SessionRow[]>();
  for (const row of deps.store.runningSessions())
    byMachine.set(row.machine, [...(byMachine.get(row.machine) ?? []), row]);
  const pass = deps.reach?.begin() ?? null;
  const deadline = clockDeadline(deps.clock, MACHINE_CHECK_MS);
  const checks = await Promise.all(
    [...byMachine].map(async ([machine, rows]) => {
      let live = true;
      const confirmed = new Set<string>();
      const work = checkMachine(machine, rows, pass, deps, () => live, confirmed);
      const done = machine === HQ ? await work : await deadline.within(work);
      const result = "warnings" in done ? done : done.done ? done.value : null;
      if (result === null) live = false;
      return { machine, rows, result, confirmed };
    }),
  );
  // A usage read that hangs after the status was read leaves the machine reachable and its
  // rows checked. Each machine's reads have one deadline; after it no read starts or writes.
  await Promise.all(
    checks.map(async ({ machine, result }) => {
      if (result === null || result.measured.length === 0) return;
      let usageLive = true;
      const reads = (async () => {
        for (const row of result.measured) {
          if (!usageLive) return;
          const warning = await measure(row, deps, () => usageLive);
          if (usageLive && warning !== null) result.warnings.push(warning);
        }
      })();
      const done = await clockDeadline(deps.clock, MACHINE_CHECK_MS).within(reads);
      if (!done.done) {
        usageLive = false;
        result.warnings.push(`machine ${machine}: usage not read within ${MACHINE_CHECK_MS} ms`);
      }
    }),
  );
  const out: MachinesRefreshed = { warnings: [], unreachable: [], answered: [], unchecked: [] };
  for (const { machine, rows, result, confirmed } of checks) {
    if (result === null)
      out.warnings.push(`machine ${machine} did not answer in ${MACHINE_CHECK_MS} ms`);
    else out.warnings.push(...result.warnings);
    if (result === null || result.unreachable) out.unreachable.push(machine);
    else if (machine !== HQ) out.answered.push(machine);
    out.unchecked.push(...uncheckedOf(rows, result, deps, confirmed));
  }
  return out;
}

/** Reads a gone session's usage again when the read at its exit failed. */
async function finishUsage(
  row: SessionRow,
  deps: LifecycleDeps,
  current?: () => boolean,
  left?: () => number,
): Promise<Measured> {
  const measured = await measureBoth(row, deps, current, left);
  if (measured.usageRead && (current?.() ?? true)) deps.store.markFinalUsage(row.session_id);
  return measured;
}

/** The longest one remote read of a poll pass may take; a read past it is cut and counted as failed. */
export const REMOTE_READ_MS = 5_000;

/** The total time one pass spends on final-usage reads of gone rows, all machines together. */
export const USAGE_TOTAL_MS = 30_000;

/**
 * True when the machine gets no usage read: it is recorded stopped, its power read says
 * so, or its power read did not answer in time (it has failed in this pass).
 */
async function machineSkipped(
  machine: string,
  pass: ReturnType<Reach["begin"]> | null,
  deps: LifecycleDeps,
  total: ReturnType<typeof clockDeadline> | null,
): Promise<boolean> {
  if (machine === HQ) return false;
  if (deps.store.getMachinePower(machine)?.state === "stopped") return true;
  if (pass === null) return false;
  const ms = total === null ? REMOTE_READ_MS : Math.min(REMOTE_READ_MS, total.remainingMs());
  const read = await clockDeadline(deps.clock, ms).within(pass.read(machine));
  return !read.done || read.value.state === "stopped";
}

/** `machineSkipped` with one power read for each machine in a pass. */
function skippedMachines(
  deps: LifecycleDeps,
  total: ReturnType<typeof clockDeadline> | null,
): (machine: string) => Promise<boolean> {
  const seen = new Map<string, boolean>();
  const pass = deps.reach?.begin() ?? null;
  return async (machine) => {
    const known = seen.get(machine);
    if (known !== undefined) return known;
    const now = await machineSkipped(machine, pass, deps, total);
    seen.set(machine, now);
    return now;
  };
}

/** True when a machine gets no read: it failed already, or it is skipped (then it is marked bad). */
async function skipMachine(
  machine: string,
  bad: Set<string>,
  isSkipped: (machine: string) => Promise<boolean>,
  total: ReturnType<typeof clockDeadline> | null,
): Promise<boolean> {
  if (bad.has(machine)) return true;
  if (!(await isSkipped(machine)) && total?.expired() !== true) return false;
  bad.add(machine);
  return true;
}

/**
 * Reads the final usage of the gone rows. With `usageShareMs`, the reads share that time:
 * a read that passes it is abandoned and its row stays unchanged, none starts when it is
 * spent, and a machine that failed in the pass or gave no answer to a read gets no more reads.
 * Each read ends at `REMOTE_READ_MS`. A machine recorded stopped gets no read at all.
 */
async function finishAllUsage(
  deps: LifecycleDeps,
  failed: ReadonlySet<string>,
  warnings: string[],
): Promise<void> {
  const share = deps.usageShareMs;
  const deadline = share === undefined ? null : clockDeadline(deps.clock, share);
  const bad = new Set(deadline === null ? [] : failed);
  const isSkipped = skippedMachines(deps, deadline);
  for (const row of deps.store.listSessions()) {
    if (!needsFinalUsage(row, deps)) continue;
    if (deadline?.expired() === true) break;
    // A slow power read may use the rest of the total: then no usage read starts.
    if (await skipMachine(row.machine, bad, isSkipped, deadline)) continue;
    const read = await finishWithin(row, deps, deadline);
    if (read.warning !== null) warnings.push(read.warning);
    if (read.failed) bad.add(row.machine);
    if (read.empty) deps.store.appendEvent("session.usage-empty", { session: row.session_id });
  }
}

/** A read that the machine answered and that gave no usage is not made again for this long; its event keeps the time across passes. */
const EMPTY_USAGE_WAIT_MS = HOUR_MS;

/** True when the row's last read since its latest start was answered with no usage less than an hour ago. */
function emptyUsageWaits(row: SessionRow, deps: LifecycleDeps): boolean {
  const last = deps.store.eventWhere("session.usage-empty", { session: row.session_id }, "newest");
  if (last === null || last.at < (row.resumed_at ?? row.started_at)) return false;
  return deps.clock.now() - last.at < EMPTY_USAGE_WAIT_MS;
}

/** True when a gone row has no final usage yet and is not past the retry window. */
function needsFinalUsage(row: SessionRow, deps: LifecycleDeps): boolean {
  if (row.status !== "gone" || row.final_usage_at !== null) return false;
  if (emptyUsageWaits(row, deps)) return false;
  return !pastRetryWindow(row, deps);
}

/**
 * True when a gone row is too old to retry: its latest start or resume is older than
 * `GONE_WINDOW_MS`, and so is its card's latest done or blocked event, if it has one.
 * A row with no card, or a time later than now, is not past the window.
 */
export function pastRetryWindow(
  row: SessionRow,
  deps: Pick<LifecycleDeps, "store" | "clock">,
): boolean {
  if (row.card_id === null) return false;
  const now = deps.clock.now();
  if (now - (row.resumed_at ?? row.started_at) <= GONE_WINDOW_MS) return false;
  const outcome = deps.store.eventWhere(
    ["card.done", "card.blocked"],
    { card: row.card_id },
    "newest",
  );
  return outcome === null || now - outcome.at > GONE_WINDOW_MS;
}

/** One limited read: its warning, and whether it failed or was cut at its limit. */
async function finishWithin(
  row: SessionRow,
  deps: LifecycleDeps,
  total: ReturnType<typeof clockDeadline> | null,
): Promise<{
  readonly warning: string | null;
  readonly failed: boolean;
  readonly empty: boolean;
}> {
  const limit = clockDeadline(
    deps.clock,
    total === null ? REMOTE_READ_MS : Math.min(REMOTE_READ_MS, total.remainingMs()),
  );
  // A read that ends after its limit writes nothing.
  const live = () => !limit.expired();
  // The read starts after the timer is set, so a read that never answers is cut at its limit.
  const done = await limit.within(
    Promise.resolve().then(() => finishUsage(row, deps, live, limit.remainingMs)),
  );
  if (!done.done) return { warning: null, failed: true, empty: false };
  // A read the machine answered with an error keeps its row for the next pass, and the
  // machine's other rows are still read.
  return {
    warning: done.value.warning,
    failed: !done.value.usageRead && done.value.answered !== true,
    empty: !done.value.usageRead && done.value.answered === true,
  };
}

/** A gone session is checked on its worker only while its card outcome is this recent. */
export const GONE_WINDOW_MS = 24 * HOUR_MS;

/** The most time one `reconcileGone` spends on status and stop calls, all rows together. */
const GONE_BUDGET_MS = 10_000;

/**
 * Why a gone row that still runs may not be stopped, or null when it may: another Engineer
 * row of the card started or resumed after it, or the row ended with its card.
 */
function noStopReason(row: SessionRow, deps: LifecycleDeps): string | null {
  if (row.state === "ended") return null;
  const latest = row.resumed_at ?? row.started_at;
  const newer = deps.store
    .listSessions()
    .some(
      (r) =>
        r.session_id !== row.session_id &&
        r.role === "engineer" &&
        r.card_id === row.card_id &&
        (r.resumed_at ?? r.started_at) > latest,
    );
  if (newer) return null;
  return "no newer Engineer session and its card has not ended";
}

/** True when a `session.gone-checked` event is newer than the row's latest start. */
function isGoneChecked(row: SessionRow, checked: ReadonlyMap<string, number>): boolean {
  const at = checked.get(row.session_id);
  return at !== undefined && at > (row.resumed_at ?? row.started_at);
}

/** The gone Engineers on HQ or a running worker whose latest card outcome is recent. */
export function goneCandidates(deps: Pick<LifecycleDeps, "store" | "clock">): {
  row: SessionRow;
  outcome: EventRow;
}[] {
  const now = deps.clock.now();
  const found: { row: SessionRow; outcome: EventRow }[] = [];
  const checked = deps.store.fold(goneChecksFold);
  for (const row of deps.store.listSessions()) {
    if (row.status !== "gone" || row.role !== "engineer") continue;
    if (isGoneChecked(row, checked) || isStartingLocally(row, now)) continue;
    if (row.card_id === null) continue;
    // A stopped worker cannot have a running leftover; defer its history lookup too.
    // HQ is always up.
    if (row.machine !== HQ && deps.store.getMachinePower(row.machine)?.state !== "running")
      continue;
    const outcome = deps.store.eventWhere(
      ["card.done", "card.blocked"],
      { card: row.card_id },
      "newest",
    );
    if (outcome === null || now - outcome.at > GONE_WINDOW_MS) continue;
    found.push({ row, outcome });
  }
  return found;
}

/** " on <machine>" for a worker row, nothing for an HQ row. */
function where(row: SessionRow): string {
  return row.machine === HQ ? "" : ` on ${row.machine}`;
}

/**
 * Records that a gone row still runs and was left, once for each time it went gone, and
 * returns the warning. A later pass for the same gone state gives null.
 */
function flagGone(row: SessionRow, why: string, deps: LifecycleDeps): string | null {
  // A gone state starts at the newest resume of the session. Event order tells a warning
  // before it from one after it, so the clock time of the resume does not matter.
  const mine = (e: EventRow) => e.data.session === row.session_id;
  const lastResume = deps.store
    .eventsOfKind("session.resume")
    .filter(mine)
    .reduce((newest, e) => Math.max(newest, e.id), 0);
  const flagged = deps.store
    .eventsOfKind("session.gone-but-running")
    .some((e) => mine(e) && e.id > lastResume);
  if (flagged) return null;
  deps.store.appendEvent("session.gone-but-running", {
    session: row.session_id,
    machine: row.machine,
    card: row.card_id,
  });
  return `${sessionAddress(row)} was recorded gone but still runs${where(row)}; not stopped (${why}); run devd stop ${row.session_id} if it should end`;
}

/** True for the error of a call that the pass gave up on and makes again next time. */
function isDeferral(e: unknown): e is Error {
  return e instanceof Error && Reflect.get(e, "deferral") === true;
}

/** Stops a gone row's unit within the budget left; returns the warning. */
async function stopOrphan(
  row: SessionRow,
  runner: SessionRunner,
  deadline: ReturnType<typeof clockDeadline>,
  deps: LifecycleDeps,
): Promise<string> {
  const label = sessionAddress(row);
  if (deadline.expired()) return `${label}: no time left to stop it on ${row.machine}`;
  // `stop` takes no signal: on abort the race ends, so a stop that never answers cannot hold us.
  const stopped = await settleWithin(deps.clock, deadline.remainingMs(), (signal) => {
    const pending = runner.stop(refOf(row));
    pending.catch(() => undefined);
    const aborted = new Promise<null>((resolve) =>
      signal.addEventListener("abort", () => resolve(null)),
    );
    return Promise.race([pending, aborted]);
  });
  if (!stopped.done || stopped.value === null)
    return `${label}: its stop did not answer in time on ${row.machine}`;
  if (!stopped.value.ok) return `${label}: ${describeSessionError(stopped.value.error)}`;
  deps.store.appendEvent("session.orphan-stopped", {
    session: row.session_id,
    machine: row.machine,
    card: row.card_id,
  });
  return `${label} was recorded gone but still ran${where(row)}; stopped it`;
}

/** Records that a gone row does not run, unless it was resumed since `since`. */
function markGoneChecked(row: SessionRow, since: number, deps: LifecycleDeps): void {
  const now = deps.store.getSession(row.session_id);
  if (now === null || (now.resumed_at ?? now.started_at) !== since) return;
  deps.store.appendEvent("session.gone-checked", {
    session: row.session_id,
    machine: row.machine,
    card: row.card_id,
  });
}

/**
 * Asks the runner of each Engineer recorded gone with a recent card outcome whether its
 * process still runs. One that a newer Engineer row or a later `card.done` has replaced
 * is stopped; any other is flagged once and left. Returns the ids of the rows it found running or could
 * not check, which recovery must not touch in this refresh.
 */
async function reconcileGone(deps: LifecycleDeps, warnings: string[]): Promise<Set<string>> {
  const skip = new Set<string>();
  const deadline = clockDeadline(deps.clock, GONE_BUDGET_MS);
  for (const { row } of goneCandidates(deps)) {
    const unknown = (why: string) => {
      skip.add(row.session_id);
      warnings.push(`${sessionAddress(row)}: ${why}; its state on ${row.machine} is unknown`);
    };
    if (deadline.expired()) {
      unknown("no time left to check it");
      continue;
    }
    const runner = runnerOf(row, deps);
    const since = row.resumed_at ?? row.started_at;
    const readMs = Math.min(REMOTE_READ_MS, deadline.remainingMs());
    const seen = await settleWithin(deps.clock, readMs, (signal) =>
      runner.status(refOf(row), {
        timeoutMs: readMs,
        signal,
      }),
    );
    if (!seen.done) unknown("its status did not answer in time");
    else if (!seen.value.ok) unknown(describeSessionError(seen.value.error));
    else if (seen.value.value !== "running") markGoneChecked(row, since, deps);
    else {
      skip.add(row.session_id);
      const warning = await leaveOrStop(row, runner, deadline, deps);
      if (warning !== null) warnings.push(warning);
    }
  }
  return skip;
}

/** A gone row that still runs: stopped when its card outcome allows, else flagged once. */
async function leaveOrStop(
  row: SessionRow,
  runner: SessionRunner,
  deadline: ReturnType<typeof clockDeadline>,
  deps: LifecycleDeps,
): Promise<string | null> {
  const why = noStopReason(row, deps);
  if (why !== null) return flagGone(row, why, deps);
  // A late call for this one row is its warning; the next row is still checked.
  return stopOrphan(row, runner, deadline, deps).catch((e: unknown) => {
    if (!isDeferral(e)) throw e;
    return `${sessionAddress(row)}: ${e.message}`;
  });
}

/**
 * `devd sessions`: checks each live session on this machine. A process that has ended
 * is recorded as gone with no reason; an Engineer past its wall-time limit is stopped
 * with reason `wall-time`, or with no reason when its process had already ended; each
 * checked session's usage is read from its transcript. A gone session whose last read
 * failed is read again. Tick owns automatic message delivery and recovery. Returns every
 * session, live or gone, and the warnings of checks that failed.
 */
export async function refreshSessions(
  deps: LifecycleDeps,
  _env: Env = {},
  opts: { readonly skipFinalUsage?: boolean } = {},
): Promise<
  Result<
    {
      readonly rows: readonly SessionRow[];
      readonly warnings: string[];
      /** The machines whose check did not finish in time or found them stopped. */
      readonly unreachable?: readonly string[];
      /** The worker machines that had a running session at the start of the call and answered. */
      readonly answered?: readonly string[];
      /** Session rows whose refresh or gone reconciliation failed. */
      readonly unchecked?: readonly string[];
    },
    LifecycleError
  >
> {
  const lock = await sessionsLock(deps);
  if (!lock.ok) return err({ kind: "lock", detail: lock.error });
  try {
    const warnings: string[] = [];
    const machines = await refreshMachines(deps);
    warnings.push(...machines.warnings);
    const { unreachable, answered } = machines;
    const unchecked = new Set(machines.unchecked);
    if (opts.skipFinalUsage !== true) await finishAllUsage(deps, new Set(unreachable), warnings);
    if (deps.recoverSessions === false)
      return ok({
        rows: deps.store.listSessions(),
        warnings,
        unreachable,
        answered,
        unchecked: [...unchecked],
      });
    for (const id of await reconcileGone(deps, warnings)) unchecked.add(id);
    return ok({
      rows: deps.store.listSessions(),
      warnings,
      unreachable,
      answered,
      unchecked: [...unchecked],
    });
  } finally {
    lock.value.release();
  }
}
