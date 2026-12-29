import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import type { Clock } from "../core/clock.ts";
import {
  type Config,
  type EscalationLevel,
  tickStepErrorLimit,
  tickStepRetryMs,
} from "../core/config.ts";
import { isUnresolvedKey } from "../core/ids.ts";
import type { Logger } from "../core/log.ts";
import type { Store } from "../core/store.ts";
import { VERSION } from "../core/version.ts";
import type { ReviewerFactory } from "../gates/review/reviewer.ts";
import type { ProviderDeps } from "../machines/types.ts";
import type { LifecycleDeps } from "../sessions/lifecycle.ts";
import type { MachineDeps } from "../sessions/machine.ts";
import type { ClaudePlan, MachineSize } from "../sessions/standalone-slots.ts";
import type { TrackerFactory } from "../trackers/tracker.ts";
import { observeFailure } from "./blocker.ts";
import { TickCallError, type TickCalls, TickDeferred } from "./calls.ts";
import { escalate } from "./escalate.ts";
import type { GroomSeams } from "./groom-state.ts";
import type { GroomUnits } from "./groom-unit.ts";
import { isParked } from "./park.ts";
import type { RetroReviewFn } from "./retro-types.ts";
import type { TellFn, TickSeams } from "./types.ts";
import { settleUnsetKeys } from "./unset-keys.ts";

export type TickStage =
  | "scan"
  | "session"
  | "row"
  | "card"
  | "verify"
  | "raise"
  | "resume"
  | "record"
  | "escalate"
  | "spawn"
  | "stop"
  | "orphan"
  | "published"
  | "ci";

/** One error that marked the pass as failed, kept for the command to print. */
export type PassError = {
  readonly stage: TickStage;
  readonly project: string;
  readonly card: string | null;
  readonly error: string;
};

export type TickAction =
  | "resume"
  | "raise-cap"
  | "cap-limit"
  | "stop"
  | "spawn"
  | "skip"
  | "fail"
  | "release-due";

/** What one project's pass has written so far; `tick.run` reports it. */
export type Tally = {
  rows: number;
  acted: number;
  flags: number;
  notices: number;
  errors: number;
  /** The `tick.error` events the store took; `errors` also counts those it refused. */
  errorEvents: number;
  /** The errors that name no card: the step as a whole failed. An error of one card never holds a step. */
  stepErrors?: number;
  unreachable: string[];
  flagKeys: string[];
};

/** A flag a pass wrote. */
export type FlagWritten = {
  readonly card: string;
  readonly key: string;
  readonly text: string;
  /** Escalation levels for this flag instead of `tick.escalate_to`. */
  readonly levels?: readonly EscalationLevel[];
  /** Milliseconds to wait before moving up a level, instead of `tick.escalate_after_ticks`. */
  readonly waitMs?: number;
};

/** What one triage call reports: the sessions asked, the state each got, and how it ended. */
export type TriageCallRecord = {
  readonly sessions: readonly string[];
  /** Per session, in `sessions` order: its stored state, or `unsure-retry` when it is asked again. */
  readonly states: readonly string[];
  readonly outcome: "ok" | "timeout" | "failed" | "invalid";
  readonly duration_ms: number;
};

export type TickCtx = {
  readonly config: Config;
  /** Builds the tracker of a project's connection. */
  readonly tracker: TrackerFactory;
  /**
   * Runs `body` with the sessions lock released, as a nested command that takes the lock
   * itself needs, then takes the lock again. When it cannot, `lockLost` holds the reason.
   */
  readonly unlocked: <T>(body: () => Promise<T>) => Promise<T>;
  /** Set when the sessions lock could not be taken again; the pass ends. */
  lockLost: string | null;
  readonly store: Store;
  /** The deadlines of this pass; `life`, `seams` and `tell` already run through them. A test ctx may leave it out. */
  readonly calls?: TickCalls;
  readonly life: LifecycleDeps;
  /** The version of the devd that runs this pass: HQ's installed version. */
  readonly version: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly seams: TickSeams;
  /** Reads the Claude plan for the standalone slot count; absent means `claude auth status`. */
  readonly planRead?: (() => Promise<ClaudePlan | null>) | undefined;
  /** The cores and memory the standalone slot count reads; absent means this machine's. */
  readonly machineSize?: MachineSize | undefined;
  /** The command runner of the unlisted-VM check; absent means the real runner. */
  readonly exec?: ProviderDeps["exec"];
  /** The HQ machine deps of the Bun pin check; absent means that rule does nothing. */
  readonly machine?: MachineDeps | undefined;
  /** Where the unlisted-VM check logs a failed list; absent means no log. */
  readonly logger?: Logger;
  /** The levels a flag goes up through, and the `tick.run`s it waits between them. */
  readonly escalation: {
    readonly to: readonly EscalationLevel[];
    readonly afterTicks: number;
    /** Notices per project in a rolling hour; default 10 when unset. */
    readonly noticesPerHour?: number;
  };
  /** Runs `devd <argv>` in this process with its output captured. */
  readonly tell: TellFn;
  /** A test seam of the matrix rule, called after its reservation read and before the append. */
  readonly matrixAfterRead?: () => void;
  /** The tally of the project being passed. */
  tally: Tally;
  /** The open unset-key connections of the project's pass; unset outside a project pass. */
  unsetOpen?: Set<string> | undefined;
  /** The box ledger count each worker reported to this pass's `live` call; a worker not called is absent. */
  boxCounts?: Map<string, { n: number; cap: number } | null> | undefined;
  /** Set when a runner `resume` succeeded; the rules reset it before each resume. */
  readonly resumed: { landed: boolean; held?: string | null };
  /** True once the run recorded a `tick.error` (or could not). */
  failed: boolean;
  /** Each error that failed the pass, in order; the tally is replaced for each project, this list is not. */
  errors?: PassError[] | undefined;
  /** Takes the record of each triage call; a test ctx may leave it out. */
  /** One record per recovery sweep: the addresses and the number visited. */
  readonly sweepLog?: ((record: { addresses: number; visited: number }) => void) | undefined;
  readonly triageLog?: ((record: TriageCallRecord) => void) | undefined;
  /** Takes the wall time of one phase of the pass; a test ctx may leave it out. */
  readonly phase?: ((phase: string, project: string | null, ms: number) => void) | undefined;
  /** Takes the read record of each TL wake that reached its candidate list; a test ctx may leave it out. */
  readonly wakeRead?: ((record: TlWakeRead) => void) | undefined;
  /** The calls of the tick groom (review, classifier, writer, file read); unset: the groom does nothing. */
  readonly groom?: GroomSeams | undefined;
  /** The calls that start the groom's model units and read their state; unset: the groom does nothing. */
  readonly groomUnits?: GroomUnits | undefined;
  /** The reviewer factory with no hold applied, for the probe of a held provider; unset: no probe. */
  readonly limitProbe?: ReviewerFactory | undefined;
  /** The review call of the retro's fix proposals; unset: no proposal is reviewed. */
  readonly retro?: { readonly review: RetroReviewFn } | undefined;
};

/** What one TL wake read from the tracker, the picks in order, and the card it chose. */
export type TlWakeRead = {
  readonly project: string;
  readonly base_calls: number;
  readonly milestone_projects: readonly string[];
  readonly duration_ms: number;
  readonly picks: readonly {
    readonly card: string;
    readonly groom: boolean;
    readonly excluded: "suppressed" | "groom-limit" | "groom-held" | null;
  }[];
  readonly chosen: string | null;
  /** True when the project's ready-low message held groom picks at judgment. */
  readonly groom_held: boolean;
  /** The picks dropped because the current TL session acked a wake of that card and kind. */
  readonly answered: readonly { readonly card: string; readonly kind: string }[];
  /** The pick the wake would name with no answered drop. */
  readonly chosen_without_answered: { readonly card: string; readonly kind: string } | null;
};

/** The longest one step may hold up the pass before the pass goes on without it. */
export const STEP_BUDGET_MS = 30_000;
/** A step that overran its budget is not started again for this long, so it cannot hold every pass. */
export const STEP_BACKOFF_MS = 60 * 60 * 1000;

/**
 * Runs a step through `timed` under `STEP_BUDGET_MS`. A step that awaits past the budget is
 * left behind and the pass goes on. A step that blocks the thread cannot be cut in this
 * process, so one that returns late is recorded, and it is not started again for
 * `STEP_BACKOFF_MS`: the later passes skip it. Either way one `tick.step-timeout` event names the step.
 * A step that throws is not a timeout: the error goes to the caller as in `timed`.
 */
export async function budgeted(
  ctx: Parameters<typeof timed>[0] & {
    readonly store: Store;
    readonly life: { readonly clock: Clock };
  },
  step: string,
  body: () => Promise<void> | void,
  budgetMs = STEP_BUDGET_MS,
): Promise<void> {
  const clock = ctx.life.clock;
  const start = clock.now();
  const overran = ctx.store
    .eventsOfKind({ since: start - STEP_BACKOFF_MS }, "tick.step-timeout")
    .some((e) => e.data.step === step);
  if (overran) return;
  let cancel: () => void = () => {};
  const late = new Promise<boolean>((resolve) => {
    cancel = clock.timer(budgetMs, () => resolve(true));
  });
  const note = (ms: number): void => {
    try {
      ctx.store.appendEvent("tick.step-timeout", { step, ms, budget_ms: budgetMs });
    } catch {
      // A note that cannot be stored never changes the pass.
    }
  };
  try {
    const done = timed(ctx, step, null, body);
    // The step that runs on after the race keeps its own rejection from being unhandled.
    done.catch(() => {});
    const lateWin = await Promise.race([done.then(() => false), late]);
    if (lateWin) note(clock.now() - start);
    else if (clock.now() - start > budgetMs) note(clock.now() - start);
  } finally {
    cancel();
  }
}

/** Runs `body` and reports its wall time to `ctx.phase`, also when it throws. */
export async function timed<T>(
  ctx: {
    readonly phase?: TickCtx["phase"];
    readonly calls?: Pick<TickCalls, "steps"> | undefined;
    readonly life: { readonly clock: { now(): number } };
  },
  phase: string,
  project: string | null,
  body: () => Promise<T> | T,
): Promise<T> {
  const sink = ctx.phase;
  const steps = ctx.calls?.steps;
  steps?.push(phase);
  try {
    return await timedBody(ctx, sink, phase, project, body);
  } finally {
    steps?.pop();
  }
}

async function timedBody<T>(
  ctx: { readonly life: { readonly clock: { now(): number } } },
  sink: TickCtx["phase"],
  phase: string,
  project: string | null,
  body: () => Promise<T> | T,
): Promise<T> {
  let start: number | null = null;
  try {
    if (sink !== undefined) start = ctx.life.clock.now();
  } catch {
    // No start time: the body still runs, untimed.
  }
  if (sink === undefined || start === null) return await body();
  try {
    return await body();
  } finally {
    try {
      sink(phase, project, Math.max(0, ctx.life.clock.now() - start));
    } catch {
      // A timing that cannot be recorded never changes the pass.
    }
  }
}

/**
 * Runs one named step of the pass, alone. A held step is skipped until its retry time. A run
 * counts as failed when it throws or records a `tick.error`; a thrown deferral (`TickCallError`
 * with `deferral` true, or `TickDeferred`) is neither a failure nor a finished run. The store counts the failed
 * passes in a row and holds the step at `tick.step_error_limit`. A held step never stops
 * another step, another project's pass of the same step, or the delivery of messages.
 * `DEVD_TEST_FAIL_STEP` (a test seam, inert when unset) names a step, or `step:scope`, whose
 * run is replaced by a failure; `DEVD_TEST_FAIL_LOG` names a file that gets one line per run.
 */
export async function heldStep(
  ctx: TickCtx,
  step: string,
  scope: string,
  run: () => Promise<unknown>,
  onThrow: (e: unknown) => void = (e) => recordError(ctx, scope, null, "record", e),
): Promise<void> {
  const config = ctx.config;
  try {
    if (heldNow(ctx, step, scope)) return;
  } catch (e) {
    recordError(ctx, scope, null, "record", e);
    return;
  }
  const errorsBefore = ctx.tally.stepErrors ?? 0;
  let thrown: unknown = null;
  try {
    injectFault(ctx, step, scope);
    await run();
  } catch (e) {
    // A deferral is no failure: the step runs again in the next pass.
    if (e instanceof TickDeferred) return;
    thrown = e;
  }
  // A deferral is no failure and no finished run: it leaves the count as it is. The caller's
  // handler still runs, so the `tick.deferral` event is written.
  if (thrown instanceof TickCallError && thrown.deferral) {
    return handleThrow(ctx, thrown, onThrow, errorsBefore);
  }
  const failed = thrown !== null || (ctx.tally.stepErrors ?? 0) > errorsBefore;
  try {
    ctx.store.recordTickStepRun(
      step,
      scope,
      failed ? (thrown === null ? lastErrorOf(ctx) : messageOf(thrown)) : null,
      tickStepErrorLimit(config),
    );
  } catch (e) {
    recordError(ctx, scope, null, "record", e);
  }
  // The caller's handling of a throw runs after the run is counted; it may throw on.
  return handleThrow(ctx, thrown, onThrow, errorsBefore);
}

/** Runs the caller's handler of a throw, then drops the errors this step counted itself. */
function handleThrow(
  ctx: TickCtx,
  thrown: unknown,
  onThrow: (e: unknown) => void,
  errorsBefore: number,
): void {
  try {
    if (thrown !== null) onThrow(thrown);
  } finally {
    // This step has counted its own errors: an enclosing step must not count them again.
    if (ctx.tally.stepErrors !== undefined) ctx.tally.stepErrors = errorsBefore;
  }
}

/** True while the step is held and its next retry is not due. */
function heldNow(ctx: TickCtx, step: string, scope: string): boolean {
  const hold = ctx.store.tickStepHold(step, scope);
  return (
    hold?.state === "held" &&
    ctx.life.clock.now() - (hold.held_at ?? 0) < tickStepRetryMs(ctx.config)
  );
}

/** The test seam of `heldStep`: throws for the step that `DEVD_TEST_FAIL_STEP` names. */
function injectFault(ctx: TickCtx, step: string, scope: string): void {
  const fault = ctx.env.DEVD_TEST_FAIL_STEP;
  if (fault !== step && fault !== `${step}:${scope}`) return;
  const log = ctx.env.DEVD_TEST_FAIL_LOG;
  if (log !== undefined) appendFileSync(log, `${step}:${scope}\n`);
  throw new Error(`injected fault in ${step}`);
}

/** The text of the newest `tick.error` of this pass, for the hold record. */
function lastErrorOf(ctx: TickCtx): string {
  try {
    const e = ctx.store.newestEventOfKind("tick.error");
    return typeof e?.data.error === "string" ? e.data.error : "an error was recorded";
  } catch {
    return "an error was recorded";
  }
}

/** True once the pass budget has ended: no rule takes a new row. */
export const budgetEnded = (ctx: Pick<TickCtx, "calls">): boolean => ctx.calls?.ended() === true;

export const newTally = (): Tally => ({
  rows: 0,
  acted: 0,
  flags: 0,
  notices: 0,
  errors: 0,
  errorEvents: 0,
  stepErrors: 0,
  unreachable: [],
  flagKeys: [],
});

export const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const STACK_LINES = 12;

/** The first lines of the stack of a thrown `Error`, or no field for any other failure. */
function stackField(failure: unknown): { stack?: string } {
  if (!(failure instanceof Error) || typeof failure.stack !== "string" || failure.stack === "") {
    return {};
  }
  return { stack: failure.stack.split("\n").slice(0, STACK_LINES).join("\n") };
}

/**
 * Records a `tick.error`. An expected deferral is a `tick.deferral` event instead: it does
 * not fail the run and does not count toward the error limit. A store that cannot take it still marks the run as failed. */
export function recordError(
  ctx: Pick<TickCtx, "failed" | "tally" | "store"> & Partial<Pick<TickCtx, "config" | "errors">>,
  project: string,
  card: string | null,
  stage: TickStage,
  failure: unknown,
  extra: Readonly<Record<string, string>> = {},
): void {
  const error = messageOf(failure);
  if (failure instanceof TickDeferred) {
    try {
      ctx.store.appendEvent("tick.read-deferred", {
        project,
        card,
        stage,
        label: error,
        lane: failure.lane,
        ...extra,
      });
    } catch {
      // A deferral that cannot be written is only a missing note.
    }
    return;
  }
  if (failure instanceof TickCallError && failure.deferral) {
    try {
      ctx.store.appendEvent("tick.deferral", { project, card, stage, error, ...extra });
    } catch {
      // A deferral that cannot be written is only a missing note.
    }
    return;
  }
  ctx.failed = true;
  ctx.errors?.push({ stage, project, card, error });
  ctx.tally.errors++;
  if (card === null) ctx.tally.stepErrors = (ctx.tally.stepErrors ?? 0) + 1;
  observeCardFailure(ctx.store, project, card, stage, error, ctx.config);
  try {
    ctx.store.appendEvent("tick.error", {
      project,
      card,
      stage,
      error,
      ...stackField(failure),
      ...extra,
      version: VERSION,
    });
    ctx.tally.errorEvents++;
  } catch {
    // Nothing else can take the record.
  }
}

/** Stores that a step failed for the card in this pass; a third pass in a row opens a blocker. A Canceled, Done or parked card counts nothing. */
export function observeCardFailure(
  store: Store,
  project: string,
  card: string | null,
  stage: string,
  error: string,
  config?: Config,
): void {
  if (card === null || project === "") return;
  // No tracker row or project exists for an unresolved key, so no one can work on it.
  if (isUnresolvedKey(card)) return;
  try {
    const stage_ = store.cardStage(card);
    if (stage_ === "canceled" || stage_ === "done") return;
    if (isParked(store, card, project, config)) return;
    observeFailure(store, project, card, stage, error);
  } catch {
    // A count that cannot be stored never changes the pass.
  }
}

/**
 * `recordError` for a cause that holds until something changes (a card with no Engineer
 * session, a resume refused for a missing worktree). The error is written once; a later
 * pass with the same card, stage and text writes only a `tick.deferral` note, until the cause changes or
 * `clearOnceError` marks it cleared.
 */
export function recordErrorOnce(
  ctx: Pick<TickCtx, "failed" | "tally" | "store"> & Partial<Pick<TickCtx, "config">>,
  project: string,
  card: string,
  stage: TickStage,
  failure: unknown,
): void {
  const error = messageOf(failure);
  try {
    const last = ctx.store
      .cardEventsOfKind(card, "tick.error", "tick.cause-cleared")
      .findLast((e) => e.kind === "tick.cause-cleared" || e.data.once === "1");
    if (last?.kind === "tick.error" && last.data.stage === stage && last.data.error === error) {
      // A note, not an error: it shows the pass met the card again and counts toward no limit.
      // The same error again is one failure observation of the pass, which the blocker counts.
      observeCardFailure(ctx.store, project, card, stage, error, ctx.config);
      try {
        ctx.store.appendEvent("tick.deferral", { project, card, stage, error });
      } catch {
        // A note that cannot be written is only a missing note, never a second error.
      }
      return;
    }
  } catch {
    // An unreadable history falls back to the plain record.
  }
  recordError(ctx, project, card, stage, failure, { once: "1" });
}

/**
 * Marks the once-only cause of the card as over, so the same cause later is a new error. With
 * `error`, only that cause is cleared; another outstanding cause stays quiet.
 */
export function clearOnceError(ctx: Pick<TickCtx, "store">, card: string, error?: string): void {
  try {
    const last = ctx.store
      .cardEventsOfKind(card, "tick.error", "tick.cause-cleared")
      .findLast((e) => e.kind === "tick.cause-cleared" || e.data.once === "1");
    if (last?.kind === "tick.error" && (error === undefined || last.data.error === error))
      ctx.store.appendEvent("tick.cause-cleared", { card });
  } catch {
    // A mark that cannot be written leaves the cause quiet; nothing else depends on it.
  }
}

/**
 * Appends `tick.flag` once for a key in a project; a failed append is a `record` error. A later
 * call with the same key appends nothing and still returns the flag, and the pass still counts
 * it, so the escalation goes on.
 */
export function recordFlag(
  ctx: Pick<TickCtx, "failed" | "tally" | "store">,
  project: string,
  flag: FlagWritten,
): FlagWritten | null {
  try {
    const recorded = ctx.store
      .eventsWithKey("tick.flag", flag.key)
      .some((e) => e.data.project === project);
    if (!recorded)
      ctx.store.appendEvent("tick.flag", {
        project,
        card: flag.card,
        key: flag.key,
        text: flag.text,
      });
  } catch (e) {
    recordError(ctx, project, flag.card, "record", e);
    return null;
  }
  ctx.tally.flags++;
  ctx.tally.flagKeys.push(flag.key);
  return flag;
}

/** Appends `tick.act`; a failed append is a `record` error. True when it was written. */
export function recordAct(
  ctx: Pick<TickCtx, "failed" | "tally" | "store">,
  project: string,
  act: {
    readonly key: string;
    readonly card: string;
    readonly session: string | null;
    readonly action: TickAction;
  },
): boolean {
  try {
    ctx.store.appendEvent("tick.act", { ...act });
  } catch (e) {
    recordError(ctx, project, act.card, "record", e);
    return false;
  }
  ctx.tally.acted++;
  return true;
}

/**
 * Records, once per cause, who owns a step that devd may not take and why. The event names the
 * owner and the evidence; the act key keeps a repeat pass from writing it again.
 */
export function recordBlocker(
  ctx: Pick<TickCtx, "failed" | "tally" | "store">,
  project: string,
  card: string,
  owner: string,
  evidence: string,
): void {
  const key = `recover-blocker:${card}:${createHash("sha256").update(evidence).digest("hex").slice(0, 16)}`;
  if (ctx.store.hasTickAct(key)) return;
  ctx.store.atomicallyNow(() => {
    ctx.store.appendEvent("tick.blocker", { card, project, owner, evidence });
    recordAct(ctx, project, { key, card, session: null, action: "skip" });
  });
}

/** The rules of a pass: runs them for `project` and returns the flags they wrote. */
export type Produce = (project: string, ctx: TickCtx) => Promise<readonly FlagWritten[]>;

/** A project between its two phases: its tally and what the start phase hands to maintenance. */
export interface Started<S> {
  readonly project: string;
  readonly tally: Tally;
  /** The start phase's hand-over; undefined when the phase threw, and then maintenance is skipped. */
  readonly carry: S | undefined;
  /** The open unset-key connections the start phase settled; the last phase reuses them. */
  readonly unsetOpen: Set<string> | undefined;
}

/**
 * A read that runs once per pass and key: every caller of the same key in a pass gets the first
 * call's promise, so a failed read is shared as it failed. A pass is the `calls` of its budget;
 * with none (a rule run alone) each caller reads for itself.
 */
export function oncePerPass<T>(): (
  ctx: { readonly calls?: object | undefined },
  key: string,
  read: () => Promise<T>,
) => Promise<T> {
  const passes = new WeakMap<object, Map<string, Promise<T>>>();
  return (ctx, key, read) => {
    if (ctx.calls === undefined) return read();
    const reads = passes.get(ctx.calls) ?? new Map<string, Promise<T>>();
    passes.set(ctx.calls, reads);
    let pending = reads.get(key);
    if (pending === undefined) {
      pending = Promise.resolve().then(read);
      reads.set(key, pending);
    }
    return pending;
  };
}

const installedOnce = oncePerPass<string | null>();

/** The version of the installed devd, read once per pass; null when no seam reads it or it cannot be read. */
export function installedVersionOnce(ctx: {
  readonly calls?: object | undefined;
  readonly seams: Pick<TickCtx["seams"], "installedVersion">;
}): Promise<string | null> {
  return installedOnce(
    ctx,
    "installed",
    async () => (await ctx.seams.installedVersion?.()) ?? null,
  );
}

/** A project's pass that is open before its start phase: the step that runs first uses it. */
export interface Opened {
  readonly tally: Tally;
  readonly unsetOpen: Set<string> | undefined;
}

/**
 * Opens one project's pass: its tally, its pass key and its settled unset-key connections. A
 * step that runs before the start phase opens the pass and hands it to `startProject`.
 */
export function openProject(project: string, ctx: TickCtx): Opened {
  ctx.tally = newTally();
  ctx.unsetOpen = undefined;
  ctx.store.beginPass(project);
  try {
    ctx.unsetOpen = settleUnsetKeys(ctx);
  } catch (e) {
    recordError(ctx, project, null, "row", e);
  }
  return { tally: ctx.tally, unsetOpen: ctx.unsetOpen };
}

/**
 * The start phase of one project's pass: opens the pass (unless a step opened it already) and
 * runs `produce`. A throw is a `row` error. The tally stays with the project until
 * `finishProject` writes its one `tick.run`.
 */
export async function startProject<S>(
  project: string,
  ctx: TickCtx,
  produce: (project: string, ctx: TickCtx) => Promise<S>,
  opened?: Opened,
): Promise<Started<S>> {
  let carry: S | undefined;
  let unsetOpen: Set<string> | undefined;
  if (opened === undefined) {
    ctx.tally = newTally();
    ctx.unsetOpen = undefined;
    ctx.store.beginPass(project);
  } else {
    ctx.tally = opened.tally;
  }
  try {
    unsetOpen = ctx.unsetOpen = opened === undefined ? settleUnsetKeys(ctx) : opened.unsetOpen;
    carry = await timed(ctx, "rules", project, () => produce(project, ctx));
  } catch (e) {
    recordError(ctx, project, null, "row", e);
  } finally {
    ctx.unsetOpen = undefined;
  }
  return { project, tally: ctx.tally, carry, unsetOpen };
}

/**
 * The last phase of one project's pass: runs `produce` on what the start phase handed over (not
 * when that phase threw), escalates the flags, closes the pass and writes the one `tick.run`,
 * also when the rules failed. A `tick.run` the store refuses is a `record` error.
 */
export async function finishProject<S>(
  started: Started<S>,
  ctx: TickCtx,
  produce: (project: string, ctx: TickCtx, carry: S) => Promise<readonly FlagWritten[]>,
): Promise<readonly FlagWritten[]> {
  const { project } = started;
  ctx.tally = started.tally;
  ctx.unsetOpen = started.unsetOpen;
  let flags: readonly FlagWritten[] = [];
  if (started.carry !== undefined) {
    const carry = started.carry;
    try {
      flags = await produce(project, ctx, carry);
    } catch (e) {
      recordError(ctx, project, null, "row", e);
    } finally {
      ctx.unsetOpen = undefined;
    }
  }
  ctx.unsetOpen = undefined;
  // The escalation is not rows work: the rows deadline must not refuse its calls.
  const escalation = () =>
    timed(ctx, "escalate", project, () =>
      escalate(project, ctx, flags, (card, error) =>
        recordError(ctx, project, card, "escalate", error),
      ),
    );
  await (ctx.calls === undefined ? escalation() : ctx.calls.withoutRows(escalation));
  try {
    ctx.store.endPass(project);
  } catch (e) {
    recordError(ctx, project, null, "record", e);
  }
  const t = ctx.tally;
  let stored = false;
  try {
    ctx.store.appendEvent("tick.run", {
      project,
      flag_keys: t.flagKeys,
      rows: t.rows,
      acted: t.acted,
      flags: t.flags,
      notices: t.notices,
      errors: t.errors,
      ...(t.errorEvents > 0 ? { error_events: t.errorEvents } : {}),
      unreachable: t.unreachable,
      version: VERSION,
    });
    stored = true;
  } catch (e) {
    recordError(ctx, project, null, "record", e);
  }
  if (t.errorEvents > 0) await tellRepeatedError(project, ctx, stored);
  return flags;
}

/**
 * One project's whole pass in one call: `produce` runs the rules, then one `tick.run` is
 * written, also when the rules failed.
 */
export async function tickProject(
  project: string,
  ctx: TickCtx,
  produce: Produce,
): Promise<readonly FlagWritten[]> {
  const started = await startProject<readonly FlagWritten[]>(project, ctx, produce);
  // The flags the rules wrote are the hand-over; they escalate in the last phase.
  return finishProject(started, ctx, async (_p, _c, flags) => flags);
}

/** The passes in a row with a `tick.error` at which the EM is told. */
const ERROR_RUN_TELL = 3;

/**
 * The passes in a row, newest first, whose `tick.run` holds a stored `tick.error`, and the id
 * of the clean `tick.run` that ends the run (0 when none). A pass whose own `tick.run` the
 * store refused is not among the runs; it still counts.
 */
export function errorStreak(
  store: Store,
  project: string,
  stored: boolean,
): { streak: number; since: number } {
  let streak = stored ? 0 : 1;
  let since = 0;
  store.eachEventNewestFirst("tick.run", { project }, (run) => {
    const n = run.data.error_events;
    if (typeof n !== "number" || n <= 0) {
      since = run.id;
      return false;
    }
    streak++;
    return true;
  });
  return { streak, since };
}

/**
 * Tells the EM once when `ERROR_RUN_TELL` passes in a row each wrote a `tick.error`
 * event. The count reads the stored `tick.run`s, as each tick is a new process; the pass in hand is the
 * newest of them. The same error text is not told again in a run; a pass with no
 * `tick.error` ends the run. A failed tell is a `tick.error` and is tried again next pass.
 */
export async function tellRepeatedError(
  project: string,
  ctx: Pick<TickCtx, "store" | "tell" | "failed" | "tally">,
  stored: boolean,
): Promise<void> {
  try {
    const { streak, since } = errorStreak(ctx.store, project, stored);
    if (streak < ERROR_RUN_TELL) return;
    const newest = ctx.store.eventWhere("tick.error", { project }, "newest");
    if (newest === null) return;
    const text = String(newest.data.error);
    const card = newest.data.card === null ? "none" : String(newest.data.card);
    // The newest alert of the run, if any: one at or before `since` belongs to an older run.
    const alert = ctx.store.eventWhere("tick.error-run", { project }, "newest");
    if (alert !== null && alert.id > since && alert.data.error === text) return;
    const line = `devd tick: ${project} had a tick.error on ${streak} passes in a row: ${text} (card ${card})`;
    const res = await ctx.tell(["tell", "em", line], undefined, undefined, "tick-error-run");
    if (res.exitCode !== 0) {
      recordError(
        ctx,
        project,
        null,
        "record",
        `tell em failed (exit ${res.exitCode}): ${(res.stderr || res.stdout).trim()}`,
      );
      return;
    }
    ctx.store.appendEvent("tick.error-run", {
      project,
      error: text,
      card: newest.data.card ?? null,
    });
  } catch (e) {
    recordError(ctx, project, null, "record", e);
  }
}
