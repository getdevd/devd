import { currentCallContext, hasOwnStep, inCallContext } from "../core/call-context.ts";
import { currentCallScope, inCallScope } from "../core/call-scope.ts";
import type { Clock } from "../core/clock.ts";
import { type Config, type Connection, TICK_LIMIT_DEFAULTS } from "../core/config.ts";
import { clockDeadline } from "../core/deadline.ts";
import { Deferred } from "../core/deferred.ts";
import { LinearId } from "../core/ids.ts";
import { CHECK_CALL_MS } from "../core/owner-need-check.ts";
import { err, ok, type Result } from "../core/result.ts";
import type { SessionRow } from "../core/store.ts";
import type {
  BaseCheckRequest,
  CheckRunRequest,
  CredentialCheckRequest,
  StartReceiptRequest,
} from "../remote/worker.ts";
import type { LifecycleDeps, StagedPointerRetry } from "../sessions/lifecycle.ts";
import { startBarred } from "../sessions/place.ts";
import type { SessionRunner } from "../sessions/runner.ts";
import { type CardError, isClosedState } from "../trackers/cards.ts";
import { isLiveRead, liveRead } from "../trackers/request-timing.ts";
import type {
  Tracker,
  TrackerCard,
  TrackerCardDetail,
  TrackerError,
  TrackerFactory,
  TrackerState,
} from "../trackers/tracker.ts";
import type { AuditIo, ChangedCards, ClosedRules } from "./changed-cards.ts";
import {
  dropStart,
  launchStart,
  type StartUnits,
  startKeyOf,
  startState,
  startUnitName,
  startUnitsReady,
} from "./start-unit.ts";
import type { CommandResult, ExitRead, TickSeams } from "./types.ts";

/** The longest one external call of a tick pass may take. */
export const TICK_CALL_DEADLINE_MS = 30_000;

/**
 * How long the pass waits for the stop of a session on a worker. A stop that has not
 * answered by then runs on, detached; the next pass makes the stop again.
 */
export const TICK_STOP_WAIT_MS = 500;
/**
 * The longest a whole pass may take. It is below the 180 s `TimeoutStartSec` of the poll
 * service, so the pass releases its locks and exits before systemd kills the service.
 */
export const TICK_PASS_BUDGET_MS = TICK_LIMIT_DEFAULTS.pass_budget_ms;

/** The time one project's `tick.run` write may need; an own share leaves it for each project still to write. */
export const TICK_RUN_WRITE_MS = 2_000;

/** The reads a stage refused in the last pass is sure of in the next one. */
const LANE_READS = 2;

/** One connection's cards for this pass: the open cards and the closed ones, each read once. */
type Snapshot = {
  states: Promise<Result<TrackerState[], TrackerError>> | undefined;
  open: Promise<Result<TrackerCard[], TrackerError>> | undefined;
  closed: Promise<Result<TrackerCard[], TrackerError>> | undefined;
  /** The state a card of this pass was moved to, for a closed list that is built after the move. */
  readonly moved: Map<string, { state: TrackerState; card: TrackerCard | undefined }>;
};

/** The tracker writes that change a card: the cached copy of the card is dropped after each. */
const CARD_WRITES = new Set([
  "comment",
  "setState",
  "setMilestone",
  "setPriority",
  "updateCard",
  "addBlocks",
  "removeBlocks",
]);

/** The longest one `tell` or one `tracker.card` read may take. */
export const TICK_SLOW_CALL_MS = 5_000;
/** The most `tell` calls, and the most `tracker.card` reads, one pass starts. */
export const TICK_TELLS_PER_PASS = TICK_LIMIT_DEFAULTS.tells_per_pass;
export const TICK_READS_PER_PASS = TICK_LIMIT_DEFAULTS.reads_per_pass;
/** The groom has its own share of a pass: this much time and this many card reads. */
export const TICK_GROOM_MS = TICK_LIMIT_DEFAULTS.groom_ms;
export const TICK_GROOM_READS = TICK_LIMIT_DEFAULTS.groom_reads;
/** Each retro step has its own share of a pass: this much time and this many card reads. */
export const TICK_RETRO_MS = 30_000;
export const TICK_RETRO_READS = 12;
/** The finish step has its own share of a pass: this much time and this many card reads. */
export const TICK_FINISH_MS = 30_000;
export const TICK_FINISH_READS = 20;
/** The own share of the staging deploy step: a landed card that waits on a deploy must not wait on the budget. */
export const TICK_DEPLOY_MS = 30_000;
export const TICK_DEPLOY_READS = 5;
/** The part of the pass budget the tell and tracker stages may use together. */
export const TICK_SLOW_STAGES_MS = TICK_LIMIT_DEFAULTS.slow_stages_ms;
/**
 * The tick pass takes no new row this long after the tick stage starts. The rest of its work
 * waits for the next pass, so one pass stays short however much work is queued.
 */
export const TICK_ROWS_BUDGET_MS = TICK_LIMIT_DEFAULTS.rows_budget_ms;
/** The tracker stage starts no read when less pass budget than this is left. */
export const TICK_TRACKER_RESERVE_MS = TICK_LIMIT_DEFAULTS.tracker_reserve_ms;

/**
 * The part of the command budget that the tick leaves to the login check, the session
 * prune and the gate check. Synchronous store work cannot be cut by a timer, so the tick
 * stops taking rows this long before the budget ends, at its next check between rows.
 */
export const TICK_STAGE_RESERVE_MS = TICK_LIMIT_DEFAULTS.stage_reserve_ms;

/** The nine limits of one tick pass, as the config sets them. */
export type TickLimits = {
  readonly passBudgetMs: number;
  readonly readsPerPass: number;
  readonly tellsPerPass: number;
  readonly groomMs: number;
  readonly groomReads: number;
  readonly slowStagesMs: number;
  readonly rowsBudgetMs: number;
  readonly trackerReserveMs: number;
  readonly stageReserveMs: number;
};

/** The effective limits: each `tick` key of the config, else its default. The one reader of the keys. */
export function tickLimits(config: Pick<Config, "tick">): TickLimits {
  const t = config.tick;
  const d = TICK_LIMIT_DEFAULTS;
  return {
    passBudgetMs: t?.pass_budget_ms ?? d.pass_budget_ms,
    readsPerPass: t?.reads_per_pass ?? d.reads_per_pass,
    tellsPerPass: t?.tells_per_pass ?? d.tells_per_pass,
    groomMs: t?.groom_ms ?? d.groom_ms,
    groomReads: t?.groom_reads ?? d.groom_reads,
    slowStagesMs: t?.slow_stages_ms ?? d.slow_stages_ms,
    rowsBudgetMs: t?.rows_budget_ms ?? d.rows_budget_ms,
    trackerReserveMs: t?.tracker_reserve_ms ?? d.tracker_reserve_ms,
    stageReserveMs: t?.stage_reserve_ms ?? d.stage_reserve_ms,
  };
}

/** The time of the pass that a wait for a start unit leaves, and how often it looks for the result. */
const SPAWN_WAIT_MARGIN_MS = 1_000;
const SPAWN_POLL_MS = 250;

/** The most exit batches (of 100 gone sessions) all the scans of one pass read. */
const TICK_EXIT_BATCHES_PER_PASS = 3;

/** One timed `tell` or `tracker.card` call. */
export type CallTiming = {
  readonly card: string;
  readonly call: "tell" | "tracker.card";
  readonly ms: number;
};

/** The error a call gets when it passes its deadline or the pass budget has ended. */
export class TickCallError extends Error {
  /** True for an expected deferral (the pass budget or a quota ended): the work waits, nothing failed. */
  readonly deferral: boolean;
  constructor(message: string, deferral = false) {
    super(message);
    this.deferral = deferral;
  }
}

/** The error a read gets when the pass has used its reads: the card waits, it did not fail. */
export class TickDeferred extends Deferred {
  /** The lane that was running when the read was deferred; empty when none. */
  readonly lane: string;
  constructor(message: string, lane = "") {
    super(message);
    this.lane = lane;
  }
}

/**
 * The deadlines of one pass. Every call that reaches a machine, a pane or a session goes
 * through `call`: it ends at `TICK_CALL_DEADLINE_MS` or at the end of the pass budget,
 * whichever is first. A call that ends late is cancelled (its scope signal aborts, which
 * kills the children it started) and its result is dropped.
 */
export class TickCalls {
  readonly clock: Clock;
  /** Tracker details used to judge current evidence approvals during this pass. */
  readonly evidenceCardReads = new Map<string, Promise<Result<TrackerCardDetail, CardError>>>();
  /** Rows whose observation failed in this poll pass must not be recovered by tick. */
  readonly uncheckedSessions = new Set<string>();
  /** A failed refresh leaves every session's state unknown for this pass. */
  skipSessionRecovery = false;
  readonly #pass;
  readonly #callMs: number;
  #reserveMs = 0;
  /** The reserve of the outer pass, held back from the work of the open own shares. */
  #outerReserveMs = 0;
  /** The projects of this pass that have not yet written their `tick.run`. */
  #writers = 0;
  /** Set while the tick stage runs: its rows stop when it ends. */
  #rows: ReturnType<typeof clockDeadline> | null = null;
  /** The limits of this pass, fixed when the pass starts. */
  readonly limits: TickLimits;
  #tells = 0;
  #reads = 0;
  /** How many `withOwnShare` calls are open; a read made inside one is an own-share read. */
  #ownDepth = 0;
  #readCap: number;
  #slowUsedMs = 0;
  /** The longest a slow call has taken so far, with its overhead past the cap. */
  #slowWorstMs = 0;
  readonly #timedOut = new Set<string>();
  /** The `ensure` call of each machine in this pass, and how many times it was requested. */
  readonly #ensures = new Map<string, ReturnType<NonNullable<LifecycleDeps["ensure"]>>>();
  readonly #ensureRequests = new Map<string, number>();
  /** The label and time of each call that ended in this pass, for the slowest-calls note. */
  readonly #ended: { readonly label: string; readonly ms: number }[] = [];
  /** The cards whose read the cap refused, in order; the next pass reads them first. */
  readonly deferred: string[] = [];
  /** The stages that were refused, so the next pass leaves each of them a read. */
  readonly deferredLanes = new Set<string>();
  /** The stages refused in the last pass: each is to get one read before the others take all. */
  waitingLanes: ReadonlySet<string> = new Set();
  /** The cache of card reads across passes; the pass sets it, a test may leave it null. */
  cardCache: ChangedCards | null = null;
  readonly #connections = new Map<string, Connection>();
  /** The card snapshot of each connection of this pass. */
  readonly #snaps = new Map<string, Snapshot>();
  /** The trackers this pass opened, by connection name, for the audit of the card cache. */
  readonly #opened = new Map<string, { target: Tracker; connection: Connection }>();
  /** The stage that reads now; a stage sets it before its first card read. */
  lane = "";
  readonly #laneReads = new Map<string, number>();
  /** Called with the card and the error of a failed refresh read; the pass records it. */
  onRefreshFailure: ((row: SessionRow, error: unknown) => void) | null = null;

  /** The steps of the pass that run now, outermost first; `timed` pushes and pops them. */
  readonly steps: string[] = [];

  /** Called with each outside call that ended: its label, its time and the step that made it. */
  onCall: ((c: { label: string; ms: number; step: string }) => void) | null = null;

  /** Called with each timed `tell` and `tracker.card` call; a test or the pass sets it. */
  onTiming: ((t: CallTiming) => void) | null = null;

  constructor(
    clock: Clock,
    opts: {
      readonly budgetMs?: number;
      readonly callMs?: number;
      readonly rowsMs?: number;
      readonly limits?: TickLimits;
    } = {},
  ) {
    this.clock = clock;
    const limits = opts.limits ?? tickLimits({});
    this.limits = { ...limits, rowsBudgetMs: opts.rowsMs ?? limits.rowsBudgetMs };
    this.#readCap = limits.readsPerPass;
    this.#pass = clockDeadline(clock, opts.budgetMs ?? limits.passBudgetMs);
    this.#callMs = opts.callMs ?? TICK_CALL_DEADLINE_MS;
  }

  /** True once the pass budget has ended: the pass takes no new row. */
  expired(): boolean {
    return this.#pass.expired();
  }

  remainingMs(): number {
    return this.#pass.remainingMs();
  }

  /** The time left for work that must end before the held-back time; 0 when none is left. */
  lockWaitMs(): number {
    return Math.max(0, this.#pass.remainingMs() - this.#heldMs());
  }

  /** Sets how many projects have yet to write their `tick.run`; an own share leaves time for each. */
  setWriters(n: number): void {
    this.#writers = Math.max(0, n);
  }

  /**
   * The time of the pass that an own share must leave: the held-back reserve plus the write
   * allowance of each project that has not written its `tick.run`.
   */
  floorMs(): number {
    return this.#reserveMs + this.#outerReserveMs + this.#writers * TICK_RUN_WRITE_MS;
  }

  /** True when no more than the floor is left in the pass: an own share does not start. */
  floorReached(): boolean {
    return this.#pass.expired() || this.#pass.remainingMs() <= this.floorMs();
  }

  /** The time the work now running must leave: the reserve, and inside an own share the floor. */
  #heldMs(): number {
    return this.#ownDepth > 0 ? this.floorMs() : this.#reserveMs;
  }

  /** Holds back `ms` of the budget for the stages after the tick; 0 frees it again. */
  holdBack(ms: number): void {
    this.#reserveMs = ms;
    this.#rows = ms > 0 ? clockDeadline(this.clock, this.limits.rowsBudgetMs) : null;
  }

  /**
   * Ends the rows share: the rows deadline no longer refuses a call. The pass budget and the
   * held-back time still limit every later call, so slow rows work cannot starve a later step.
   */
  endRows(): void {
    this.#rows = null;
  }

  /**
   * Runs `work` with no rows deadline, then puts it back: the escalation of one project is not
   * rows work, but the rows work of a project after it still is.
   */
  async withoutRows<T>(work: () => Promise<T>): Promise<T> {
    const saved = this.#rows;
    this.#rows = null;
    try {
      return await work();
    } finally {
      // `holdBack(0)` or `endRows` inside `work` stays: only a deadline still set comes back.
      if (this.#rows === null) this.#rows = saved;
    }
  }

  /**
   * Runs `work` with its own share of the pass: a fresh time share of `ms` and a fresh read
   * cap of `reads`, whatever the earlier steps used. The pass budget still ends it. The
   * earlier counts return afterwards, plus what `work` used, so later steps see the true use.
   */
  async withOwnShare<T>(ms: number, reads: number, work: () => Promise<T>): Promise<T> {
    const saved = {
      rows: this.#rows,
      reserve: this.#reserveMs,
      outer: this.#outerReserveMs,
      reads: this.#reads,
      cap: this.#readCap,
      slow: this.#slowUsedMs,
    };
    // The time the earlier steps held back or used is not the groom's: it gets its own window.
    // The reserve stays a floor under the share: its work cannot use the time held back.
    this.#outerReserveMs = saved.reserve + saved.outer;
    this.#reserveMs = 0;
    this.#rows = clockDeadline(this.clock, ms);
    this.#reads = 0;
    this.#readCap = reads;
    this.#slowUsedMs = 0;
    this.#ownDepth++;
    try {
      return await work();
    } finally {
      this.#ownDepth--;
      this.#rows = saved.rows;
      this.#reserveMs = saved.reserve;
      this.#outerReserveMs = saved.outer;
      this.#readCap = saved.cap;
      this.#reads = saved.reads + this.#reads;
      this.#slowUsedMs = saved.slow + this.#slowUsedMs;
    }
  }

  #lookups = 0;
  #batchesLeft = TICK_EXIT_BATCHES_PER_PASS;
  /** The exit read of each project in this pass; its cursor is stored at the end of the pass. */
  readonly exitReads = new Map<string, ExitRead>();

  /** The exit batches the scans of the rest of this pass may still read. */
  get exitBatchesLeft(): number {
    return this.#batchesLeft;
  }

  /** Counts `used` exit batches of this pass. */
  useBatches(used: number): void {
    this.#batchesLeft = Math.max(0, this.#batchesLeft - used);
  }

  /** Counts one act lookup of this pass; false once `cap` lookups were made. */
  takeLookup(cap: number): boolean {
    if (this.#lookups >= cap) return false;
    this.#lookups += 1;
    return true;
  }

  /**
   * True once the work that runs before the held-back time must stop: the budget has
   * ended, or no more than the held-back time is left. Loops check it between units.
   */
  ended(): boolean {
    return (
      this.#pass.expired() ||
      this.#pass.remainingMs() <= this.#heldMs() ||
      this.#rows?.expired() === true
    );
  }

  /**
   * Runs `work` with a deadline. `ms` is the call deadline; the default is
   * `TICK_CALL_DEADLINE_MS`. A call that runs whole nested commands (a spawn, a machine
   * wake) passes the rest of the pass budget instead.
   */
  async call<T>(
    label: string,
    work: () => Promise<T>,
    ms = this.#callMs,
    detachAfterMs?: number,
  ): Promise<T> {
    if (this.#pass.expired()) throw new TickCallError(`${label}: the pass budget has ended`, true);
    // A call made by work that was itself cancelled starts nothing: the outer call is gone.
    const parent = currentCallScope();
    if (parent?.signal.aborted === true)
      throw new TickCallError(`${label}: the call that made it was cancelled`);
    if (this.ended())
      throw new TickCallError(`${label}: the tick's share of the budget has ended`, true);
    // A call made in the tick ends before the held-back time, so it cannot use that time.
    const passLeft = this.#pass.remainingMs() - this.#heldMs();
    const limit = Math.min(ms, passLeft);
    const abort = new AbortController();
    // Cancelling the outer call cancels the calls inside it, and the children they started.
    parent?.signal.addEventListener("abort", () => abort.abort(), { once: true });
    // The tick rule that runs, else the label; an outer step (a poll stage) is kept.
    const ctxStep = this.steps.at(-1) ?? (hasOwnStep(currentCallContext()) ? undefined : label);
    const pending = Promise.resolve().then(() =>
      inCallContext(ctxStep === undefined ? {} : { step: ctxStep }, () =>
        inCallScope({ signal: abort.signal, label, limitMs: limit }, work),
      ),
    );
    const began = this.clock.now();
    const step = this.steps.at(-1) ?? "";
    const record = () => {
      const ms = this.clock.now() - began;
      this.#ended.push({ label, ms });
      try {
        this.onCall?.({ label, ms, step });
      } catch {
        // A timing that cannot be written never fails the call.
      }
    };
    // A detached call is waited for `detachAfterMs` only; it keeps its own `limit` and runs on.
    const wait = detachAfterMs === undefined ? limit : Math.min(detachAfterMs, limit);
    const res = await clockDeadline(this.clock, wait)
      .within(pending)
      .catch((e: unknown) => {
        record();
        throw e;
      });
    if (res.done) {
      record();
      return res.value;
    }
    // The late result goes nowhere; a late rejection is not an unhandled one.
    pending.catch(() => undefined);
    if (detachAfterMs !== undefined && wait < limit) {
      record();
      throw new TickCallError(
        `${label}: no answer within ${wait / 1000} s; it runs on and is made again on the next pass`,
        true,
      );
    }
    abort.abort();
    const secs = Math.round(limit / 1000);
    // The pass, not the call's own limit, ended it: the text says so and names who used the time.
    const note = ms >= passLeft ? `, the time left in the pass` : "";
    const slowest = ms >= passLeft ? this.#slowestNote() : "";
    record();
    throw new TickCallError(`${label}: no answer within ${secs} s${note}; cancelled${slowest}`);
  }

  /** The up to three slowest calls that ended earlier in this pass, slowest first. */
  #slowestNote(): string {
    const slowest = [...this.#ended]
      .sort((a, b) => b.ms - a.ms)
      .slice(0, 3)
      .map((c) => `${c.label} ${c.ms} ms`);
    return slowest.length === 0 ? "" : `; slowest earlier calls: ${slowest.join(", ")}`;
  }

  /**
   * A `tell` or a `tracker.card` read: capped at `TICK_SLOW_CALL_MS`, counted against the
   * per-pass quota, and timed. Together they use at most `TICK_SLOW_STAGES_MS` of the pass.
   * A call that is over a limit starts nothing and throws; the rest waits for the next pass.
   */
  async slow<T>(
    call: CallTiming["call"],
    card: string,
    label: string,
    work: () => Promise<T>,
    key = card,
  ): Promise<T> {
    if (call === "tracker.card" && this.#readsRefused()) {
      if (!this.deferred.includes(card)) this.deferred.push(card);
      this.deferredLanes.add(this.lane);
      throw new TickDeferred(
        `${label}: the pass already started ${this.#readCap} reads`,
        this.lane,
      );
    }
    const left = this.limits.slowStagesMs - this.#slowUsedMs;
    const why = this.#slowRefusal(call, key, left);
    if (why !== null)
      throw new TickCallError(`${label}: ${why}; the rest waits for the next pass`, true);
    if (call === "tell") this.#tells++;
    else {
      this.#reads++;
      this.#laneReads.set(this.lane, (this.#laneReads.get(this.lane) ?? 0) + 1);
    }
    const start = this.clock.now();
    try {
      return await this.call(label, work, Math.min(TICK_SLOW_CALL_MS, left));
    } catch (e) {
      if (e instanceof TickCallError && e.message.includes("cancelled"))
        this.#timedOut.add(`${call}:${key}`);
      throw e;
    } finally {
      const ms = this.clock.now() - start;
      this.#slowUsedMs += ms;
      this.#slowWorstMs = Math.max(this.#slowWorstMs, ms);
      try {
        this.onTiming?.({ card, call, ms });
      } catch {
        // A timing that cannot be written never fails the call.
      }
    }
  }

  /**
   * True when a card read may not start: the pass has its reads, or the rest are kept for
   * stages that were refused last pass. Each such stage gets `LANE_READS` reads, which is
   * enough to read a card and check what was written to it.
   */
  #readsRefused(): boolean {
    if (this.#reads >= this.#readCap) return true;
    const read = (lane: string) => this.#laneReads.get(lane) ?? 0;
    if (this.waitingLanes.has(this.lane) && read(this.lane) < LANE_READS) return false;
    let kept = 0;
    for (const lane of this.waitingLanes)
      if (lane !== this.lane) kept += Math.max(0, LANE_READS - read(lane));
    return this.#reads + kept >= this.#readCap;
  }

  /** Why a slow call may not start, or null when it may. */
  #slowRefusal(call: CallTiming["call"], key: string, left: number): string | null {
    if (call === "tell" && this.#tells >= this.limits.tellsPerPass)
      return `the pass already started ${this.limits.tellsPerPass} tells`;
    // A call may run past its cap; none starts unless the share holds the worst call so far.
    if (left < Math.max(TICK_SLOW_CALL_MS, this.#slowWorstMs))
      return "the tell and tracker stages used their share of the pass";
    if (this.#timedOut.has(`${call}:${key}`)) return "this call was cancelled earlier in the pass";
    if (call === "tell") return null;
    if (this.remainingMs() < this.limits.trackerReserveMs)
      return `less than ${Math.round(this.limits.trackerReserveMs / 1000)} s of the pass budget is left`;
    return null;
  }

  /** `fn` with each call bounded as `label` names it. */
  wrap<A extends unknown[], R>(
    label: string,
    fn: (...args: A) => Promise<R>,
    ms?: number,
  ): (...args: A) => Promise<R> {
    return (...args) => this.call(label, () => fn(...args), ms);
  }

  #stopWaiters = 0;

  /**
   * Runs `body` with the stop of a session on a worker waiting for its result, up to the
   * general call limit, and not detaching after `TICK_STOP_WAIT_MS`. For a rule whose
   * follow-up needs the stop to be done.
   */
  async waitingForStop<T>(body: () => Promise<T>): Promise<T> {
    this.#stopWaiters++;
    try {
      return await body();
    } finally {
      this.#stopWaiters--;
    }
  }

  /** The runner with every method bounded. A method added to the interface is bounded too. */
  runner(runner: SessionRunner, name = "runner"): SessionRunner {
    // A mutable facade avoids Proxy invariants for frozen own methods.
    return new Proxy(
      { ...runner },
      {
        // A capability check (`"messages" in runner`) sees the methods of the runner's class too.
        has: (_target, prop) => Reflect.has(runner, prop),
        get: (_target, prop) => {
          const value = Reflect.get(runner, prop);
          if (typeof value !== "function") return value;
          const label = `${name}.${String(prop)}`;
          // The stop of a session on a worker never holds the pass: a slow one runs on.
          // A rule that acts on the result of the stop waits for it: see `waitingForStop`.
          const detach =
            prop === "stop" && name !== "runner" && this.#stopWaiters === 0
              ? TICK_STOP_WAIT_MS
              : undefined;
          return (...args: unknown[]) =>
            this.call(
              label,
              async () =>
                inCallContext(withSession(sessionIdOf(args[0])), () => value.apply(runner, args)),
              undefined,
              detach,
            );
        },
      },
    );
  }

  worker(worker: TickSeams["worker"]): TickSeams["worker"] {
    const {
      verifyLive,
      usable,
      probe,
      credentialCheck,
      checkRun,
      baseCheck,
      status,
      startReceipt,
      diskUse,
      publishOpenCards,
      publishLandedCards,
    } = worker;
    return {
      ...(credentialCheck === undefined
        ? {}
        : {
            credentialCheck: (alias: string, req: CredentialCheckRequest) =>
              this.call(`worker.credentialCheck ${alias}`, () =>
                credentialCheck.call(worker, alias, req),
              ),
          }),
      ...(checkRun === undefined
        ? {}
        : {
            checkRun: (alias: string, req: CheckRunRequest) =>
              this.call(
                `worker.checkRun ${alias}`,
                () => checkRun.call(worker, alias, req),
                CHECK_CALL_MS,
              ),
          }),
      // Not bounded by the pass budget: the run has its own test limit, as the check on HQ has.
      ...(baseCheck === undefined
        ? {}
        : {
            baseCheck: (alias: string, req: BaseCheckRequest) => baseCheck.call(worker, alias, req),
          }),
      ...(diskUse === undefined
        ? {}
        : {
            diskUse: (alias: string) =>
              this.call(`worker.diskUse ${alias}`, () => diskUse.call(worker, alias)),
          }),
      ...(publishOpenCards === undefined
        ? {}
        : {
            publishOpenCards: (alias: string, text: string) =>
              this.call(`worker.publishOpenCards ${alias}`, () =>
                publishOpenCards.call(worker, alias, text),
              ),
          }),
      ...(publishLandedCards === undefined
        ? {}
        : {
            publishLandedCards: (alias: string, text: string) =>
              this.call(`worker.publishLandedCards ${alias}`, () =>
                publishLandedCards.call(worker, alias, text),
              ),
          }),
      ...(probe === undefined
        ? {}
        : {
            probe: (alias: string, version: string) =>
              this.call(`worker.probe ${alias}`, () => probe.call(worker, alias, version)),
          }),
      ...(usable === undefined
        ? {}
        : {
            usable: (alias: string, version: string) =>
              this.call(`worker.usable ${alias}`, () => usable.call(worker, alias, version)),
          }),
      live: (alias, timeoutMs) =>
        this.call(`worker.live ${alias}`, () => worker.live(alias, timeoutMs)),
      stopUnit: (alias, id, timeoutMs) =>
        this.call(`worker.stopUnit ${alias}`, () => worker.stopUnit(alias, id, timeoutMs)),
      ...(status === undefined
        ? {}
        : {
            status: (alias: string, id: string) =>
              this.call(`worker.status ${alias}`, () => status.call(worker, alias, id)),
          }),
      ...(startReceipt === undefined
        ? {}
        : {
            startReceipt: (alias: string, req: StartReceiptRequest, timeoutMs?: number) =>
              this.call(`worker.startReceipt ${alias}`, () =>
                startReceipt.call(worker, alias, req, timeoutMs),
              ),
          }),
      ...(verifyLive === undefined
        ? {}
        : {
            verifyLive: (alias: string, card: string) =>
              this.call(`worker.verifyLive ${alias}`, () => verifyLive.call(worker, alias, card)),
          }),
    };
  }

  /**
   * The lifecycle deps with every runner, the wake and the card refresh bounded. The
   * wake can start a machine, which takes minutes: it gets the rest of the pass budget.
   */
  life(life: LifecycleDeps): LifecycleDeps {
    const { runnerFor, ensure, refreshCard, typeInto } = life;
    return {
      ...life,
      runner: this.runner(life.runner),
      ...(typeInto === undefined
        ? {}
        : {
            typeInto: (
              row: SessionRow,
              text: string,
              onSubmitted?: () => void,
              retryStagedPointer?: StagedPointerRetry,
            ) => this.call("typeInto", () => typeInto(row, text, onSubmitted, retryStagedPointer)),
          }),
      ...(runnerFor === undefined
        ? {}
        : { runnerFor: (machine: string) => this.runner(runnerFor(machine), machine) }),
      ...(ensure === undefined
        ? {}
        : {
            ensure: (alias: string) =>
              life.store.getMachinePower(alias)?.state !== "running" &&
              startBarred(life.machines, alias)
                ? Promise.resolve(err(`machine ${alias} is not started: engineers=false`))
                : this.#ensureOnce(alias, ensure),
          }),
      // The refresh is a card read: it counts against the per-pass read cap. A refused one
      // defers the resume; a failed one is recorded, and the resume goes on with the saved text.
      ...(refreshCard === undefined
        ? {}
        : {
            refreshCard: (row) => this.#refresh(refreshCard, row),
          }),
    };
  }

  /**
   * One `ensure` call for each machine in this pass. A later request for the alias awaits the
   * same promise, so a failure is returned again and not tried again until the next pass.
   */
  #ensureOnce(
    alias: string,
    ensure: NonNullable<LifecycleDeps["ensure"]>,
  ): ReturnType<NonNullable<LifecycleDeps["ensure"]>> {
    this.#ensureRequests.set(alias, (this.#ensureRequests.get(alias) ?? 0) + 1);
    const known = this.#ensures.get(alias);
    if (known !== undefined) return known;
    const first = this.call(`ensure ${alias}`, () => ensure(alias), this.remainingMs());
    this.#ensures.set(alias, first);
    return first;
  }

  /** The machines that 2 or more `ensure` requests of this pass named, with their counts. */
  repeatedEnsures(): { readonly alias: string; readonly requests: number }[] {
    return [...this.#ensureRequests]
      .filter(([, requests]) => requests >= 2)
      .map(([alias, requests]) => ({ alias, requests }));
  }

  /** A card refresh as a counted read; a failed one is reported, a deferred one is not. */
  async #refresh(
    refresh: (row: SessionRow) => Promise<string | null>,
    row: SessionRow,
  ): Promise<string | null> {
    try {
      // The refresh runs before an Engineer starts or resumes: its card read is live (D4).
      const warning = await this.slow("tracker.card", row.card_id ?? "", "refreshCard", () =>
        liveRead(() => refresh(row)),
      );
      if (warning !== null) this.onRefreshFailure?.(row, warning);
      return warning;
    } catch (e) {
      if (!(e instanceof Deferred)) this.onRefreshFailure?.(row, e);
      throw e;
    }
  }

  /** The tracker factory with every tracker request bounded. */
  tracker(factory: TrackerFactory): TrackerFactory {
    return (name, connection, credential, origin): Tracker => {
      const tracker = factory(name, connection, credential, origin);
      this.#opened.set(name, { target: tracker, connection });
      this.#connections.set(name, connection);
      return new Proxy(tracker, {
        get: (target, prop) => {
          const value = Reflect.get(target, prop);
          if (typeof value !== "function") return value;
          const label = `tracker.${String(prop)}`;
          if (prop === "card")
            return (...args: unknown[]) => this.#cardRead(name, target, connection, args);
          if (prop === "cardsInStates")
            return (ids: readonly string[], updatedSince?: number) =>
              updatedSince !== undefined || this.cardCache === null
                ? this.call(label, async () => target.cardsInStates(ids, updatedSince))
                : this.#listRead(name, target, connection, ids);
          if (CARD_WRITES.has(String(prop)) || prop === "createCard")
            return (...args: unknown[]) =>
              this.#cardWrite(name, label, () => value.apply(target, args), args);
          return (...args: unknown[]) => this.call(label, async () => value.apply(target, args));
        },
      });
    };
  }

  /**
   * A `tracker.card` read. A cached copy of an unchanged card answers with no tracker request
   * and no count against the read cap; any other read goes to the tracker and keeps its copy.
   */
  async #cardRead(
    name: string,
    target: Tracker,
    connection: Connection,
    args: unknown[],
  ): Promise<Result<TrackerCardDetail, TrackerError>> {
    const id = String(args[0] ?? "");
    const cache = this.cardCache;
    const fetch = () =>
      this.slow("tracker.card", id, "tracker.card", async () => {
        cache?.noteRead(name, id, this.#ownDepth > 0);
        const res = await target.card(LinearId.parse(id));
        if (res.ok) cache?.keep(name, res.value);
        return res;
      });
    if (cache === null || isLiveRead()) return fetch();
    const hit = await cache.lookup(name, id, this.#changeQuery(target), closedRules(connection));
    return hit === null ? fetch() : ok(hit);
  }

  /** The one query of a pass for the cards that changed since a time (all of them without one). */
  #changeQuery(target: Tracker) {
    return (since: number | undefined) =>
      this.call("tracker.changed", async () => {
        const states = await target.states();
        if (!states.ok) return states;
        return target.cardsInStates(
          states.value.map((st) => st.id),
          since,
        );
      });
  }

  #snapshot(name: string): Snapshot {
    let snap = this.#snaps.get(name);
    if (snap === undefined) {
      snap = { states: undefined, open: undefined, closed: undefined, moved: new Map() };
      this.#snaps.set(name, snap);
    }
    return snap;
  }

  /**
   * A list read of the pass, answered from the connection's snapshot. The open cards are read
   * from the tracker once; the closed ones come from the stored list that the pass's change query
   * brings up to date. A set with a state the snapshot does not know goes to the tracker. A failed
   * read is returned to the step that asked and is kept by no one.
   */
  async #listRead(
    name: string,
    target: Tracker,
    connection: Connection,
    ids: readonly string[],
  ): Promise<Result<TrackerCard[], TrackerError>> {
    const cache = this.cardCache;
    const snap = this.#snapshot(name);
    snap.states ??= this.call("tracker.states", async () => target.states());
    const states = await snap.states;
    if (!states.ok) {
      snap.states = undefined;
      return states;
    }
    const closedIds = new Set(
      states.value.filter((s) => isClosedState({ connection }, s)).map((s) => s.id),
    );
    const openIds = states.value.filter((s) => !closedIds.has(s.id)).map((s) => s.id);
    const known = new Set([...closedIds, ...openIds]);
    if (cache === null || ids.some((id) => !known.has(id)))
      return this.call("tracker.cardsInStates", async () => target.cardsInStates(ids));
    const wanted = new Set(ids);
    const found: TrackerCard[] = [];
    if (ids.some((id) => !closedIds.has(id))) {
      snap.open ??= this.call("tracker.cardsInStates", async () => target.cardsInStates(openIds));
      const open = await snap.open;
      if (!open.ok) {
        snap.open = undefined;
        return open;
      }
      found.push(...open.value.filter((c) => wanted.has(c.state.id)));
    }
    if (ids.some((id) => closedIds.has(id))) {
      snap.closed ??= this.#closedList(name, target, connection, snap, [...closedIds]);
      const closed = await snap.closed;
      if (!closed.ok) {
        snap.closed = undefined;
        return closed;
      }
      found.push(...closed.value.filter((c) => wanted.has(c.state.id)));
    }
    return ok(found);
  }

  async #closedList(
    name: string,
    target: Tracker,
    connection: Connection,
    snap: Snapshot,
    closedIds: readonly string[],
  ): Promise<Result<TrackerCard[], TrackerError>> {
    const cache = this.cardCache;
    if (cache === null) return ok([]);
    const rules = closedRules(connection);
    const read = await cache.closed(name, this.#changeQuery(target), rules, () =>
      this.call("tracker.cardsInStates", async () => target.cardsInStates(closedIds)),
    );
    if (!read.ok) return read;
    // A move of this pass is newer than the stored list.
    let cards = read.value;
    for (const [id, move] of snap.moved) {
      const was = cards.find((c) => c.id === id) ?? move.card;
      cards = cards.filter((c) => c.id !== id);
      if (was !== undefined && rules.isClosed({ ...was, state: move.state }))
        cards.push({ ...was, state: move.state });
    }
    return ok(cards);
  }

  /**
   * A write of the pass reaches the snapshot. A state move that worked moves the card at once.
   * Any other write, and a write whose outcome is unknown, drops what the snapshot holds of the
   * cards it names: the open list is read again, and the closed list asks the change query again,
   * also when it is not built yet.
   */
  async #noteWrite(
    name: string,
    label: string,
    args: readonly unknown[],
    succeeded: boolean,
  ): Promise<void> {
    const snap = this.#snaps.get(name);
    const method = label.slice("tracker.".length);
    if (method === "comment") return;
    if (snap === undefined) {
      // No list is built yet: the one built later sees the write through a new change query.
      this.cardCache?.refresh(name);
      return;
    }
    const ids = args
      .slice(0, method.endsWith("Blocks") ? 2 : 1)
      .filter((a): a is string => typeof a === "string");
    const open = snap.open === undefined ? undefined : await snap.open;
    const closed = snap.closed === undefined ? undefined : await snap.closed;
    const states = snap.states === undefined ? undefined : await snap.states;
    const to =
      method === "setState" && succeeded && states?.ok === true
        ? states.value.find((s) => s.id === args[1])
        : undefined;
    const [id] = ids;
    if (id !== undefined && to !== undefined) {
      this.#moveCard(name, snap, id, to, open, closed);
      // A closed list built later reads the stored list: it asks the change query again.
      this.cardCache?.refresh(name);
      return;
    }
    const holds = (list: Result<TrackerCard[], TrackerError> | undefined) =>
      list?.ok === true && list.value.some((c) => ids.includes(c.id));
    if (method === "createCard" || holds(open)) snap.open = undefined;
    if (holds(closed)) snap.closed = undefined;
    // A closed list not built yet reads the stored list: it must see this write too.
    this.cardCache?.refresh(name);
  }

  /** A state move of the pass: the card changes list at once, and a later closed list sees it. */
  #moveCard(
    name: string,
    snap: Snapshot,
    id: string,
    to: TrackerState,
    open: Result<TrackerCard[], TrackerError> | undefined,
    closed: Result<TrackerCard[], TrackerError> | undefined,
  ): void {
    const lists = [open, closed].flatMap((l) => (l?.ok ? [l.value] : []));
    const was = lists.flatMap((l) => l.filter((c) => c.id === id))[0];
    snap.moved.set(id, { state: to, card: was });
    for (const list of lists) {
      const at = list.findIndex((c) => c.id === id);
      if (at >= 0) list.splice(at, 1);
    }
    if (was === undefined) {
      // The card is in no list the pass holds: the open list is read again when it is used.
      if (open?.ok) snap.open = undefined;
      return;
    }
    const side = closedOf(this.#connections.get(name), to) ? closed : open;
    if (side?.ok) side.value.push({ ...was, state: to });
    // A card it blocks shows the blocker's state in its own entry: the open list is read again.
    const blocked = (c: TrackerCard) => !c.blockersComplete || c.blockedBy.some((b) => b.id === id);
    if (open?.ok && open.value.some(blocked)) snap.open = undefined;
  }

  /**
   * The audit of the card cache of every connection this pass opened (see `ChangedCards.audit`).
   * Its listing is one bounded call; its re-reads are `tracker.card` reads of the pass, so the
   * read cap holds. A connection whose tracker has no listing is not audited.
   */
  async auditCache(): Promise<void> {
    const cache = this.cardCache;
    if (cache === null) return;
    const ios = new Map<string, AuditIo>();
    for (const [name, { target, connection }] of this.#opened) {
      const listing = target.openCardTimes?.bind(target);
      if (listing === undefined) continue;
      ios.set(name, {
        list: () =>
          this.call("tracker.openCardTimes", async () => {
            const states = await target.states();
            if (!states.ok) return states;
            return listing(
              states.value.filter((st) => !isClosedState({ connection }, st)).map((st) => st.id),
            );
          }),
        canRead: () => !this.#readsRefused(),
        read: (id) =>
          this.slow("tracker.card", id, "cacheAudit", async () => {
            cache.noteRead(name, id, this.#ownDepth > 0);
            return target.card(LinearId.parse(id));
          }),
      });
    }
    await cache.audit(ios);
  }

  /** A card write, bounded; the cached copy of each card it names is dropped after it. */
  async #cardWrite(
    name: string,
    label: string,
    write: () => unknown,
    args: readonly unknown[],
  ): Promise<unknown> {
    let succeeded = false;
    try {
      const res = await this.call(label, async () => write());
      succeeded = typeof res === "object" && res !== null && "ok" in res && res.ok === true;
      return res;
    } finally {
      // The card may have changed whether or not the write reports it: drop the copy.
      for (const id of args.slice(0, label.endsWith("Blocks") ? 2 : 1))
        if (typeof id === "string") this.cardCache?.drop(name, id);
      await this.#noteWrite(name, label, args, succeeded);
    }
  }

  /** The origin fetch of the seams, wrapped like the other reads; none when it is not given. */
  private wrapFetch(fetchOrigin: TickSeams["fetchOrigin"]): Pick<TickSeams, "fetchOrigin"> {
    return fetchOrigin === undefined ? {} : { fetchOrigin: this.wrap("fetchOrigin", fetchOrigin) };
  }

  private wrapDeploy(seams: Pick<TickSeams, "deployed" | "installedVersion">) {
    const { deployed, installedVersion } = seams;
    return {
      ...(deployed === undefined ? {} : { deployed: this.wrap("deployed", deployed) }),
      ...(installedVersion === undefined
        ? {}
        : { installedVersion: this.wrap("installedVersion", installedVersion) }),
    };
  }

  /**
   * A session start. On a machine with systemd it runs as its own unit: the end of the pass
   * never cuts it. This pass waits for its result while it has time; with none left the call
   * ends as a deferral, the unit runs on and a later pass reads the result. Where there is no
   * systemd (no `startUnits` seam), the start is a child of the pass and gets the rest of the pass budget.
   */
  private async spawn(
    seams: TickSeams,
    argv: readonly string[],
    cwd: string,
  ): Promise<CommandResult> {
    const own = seams.startUnits;
    const key = startUnitsReady(own) ? startKeyOf(argv) : null;
    if (!startUnitsReady(own) || key === null)
      return this.call("spawn", () => seams.spawn(argv, cwd), this.remainingMs());
    const unit = startUnitName(own.env, key);
    if (this.#pass.expired()) throw new TickCallError("spawn: the pass budget has ended", true);
    const state = startState(own, key, this.clock.now());
    const done = startReply(own, key, unit, state);
    if (done !== null) return done;
    if (state.kind === "none" && !launchStart(own, key, argv, cwd, this.clock.now()))
      return {
        exitCode: 1,
        stdout: "",
        stderr: `start unit ${unit} could not be launched: systemd-run did not start it\n`,
      };
    return this.waitForStart(own, key, unit);
  }

  /** Waits for the result of a start unit while the pass has time; else defers. */
  private async waitForStart(
    own: StartUnits,
    key: NonNullable<ReturnType<typeof startKeyOf>>,
    unit: string,
  ): Promise<CommandResult> {
    for (;;) {
      const left = this.#pass.remainingMs() - this.#heldMs() - SPAWN_WAIT_MARGIN_MS;
      const state = startState(own, key, this.clock.now());
      const done = startReply(own, key, unit, state);
      if (done !== null) return done;
      if (left <= 0)
        throw new TickCallError(
          `spawn: unit ${unit} runs on; the next pass reads its result`,
          true,
        );
      await this.clock.sleep(Math.min(SPAWN_POLL_MS, left));
    }
  }

  /** The ancestry seams, each call bounded. */
  private wrapAncestry({ descends, reachable }: TickSeams): Partial<TickSeams> {
    return {
      ...(descends === undefined ? {} : { descends: this.wrap("descends", descends) }),
      ...(reachable === undefined ? {} : { reachable: this.wrap("reachable", reachable) }),
    };
  }

  /**
   * The nested commands of a pass, bounded. A spawn runs unlocked and may wake a machine,
   * and a clone of a large repo is slow: both get the rest of the pass budget.
   */
  seams(seams: TickSeams): TickSeams {
    const {
      changedPaths,
      capabilityRun,
      ciLog,
      ciResults,
      clone,
      commitsAfter,
      fetchOrigin,
      head,
      hostDisk,
      hostLoad,
      httpGet,
      inTag,
      originCheck,
      pastLanding,
      published,
    } = seams;
    return {
      worker: this.worker(seams.worker),
      scan: this.wrap("scan", seams.scan),
      raiseCap: this.wrap("raiseCap", seams.raiseCap),
      spawn: (argv, cwd) => this.spawn(seams, argv, cwd),
      ...(seams.startUnits === undefined ? {} : { startUnits: seams.startUnits }),
      ...(clone === undefined
        ? {}
        : {
            clone: (repo, dir, at) =>
              this.call("clone", () => clone(repo, dir, at), this.remainingMs()),
          }),
      ...(capabilityRun === undefined
        ? {}
        : { capabilityRun: this.wrap("capabilityRun", capabilityRun) }),
      ...(hostDisk === undefined ? {} : { hostDisk }),
      ...(hostLoad === undefined ? {} : { hostLoad }),
      ...(ciResults === undefined ? {} : { ciResults: this.wrap("ciResults", ciResults) }),
      ...(ciLog === undefined ? {} : { ciLog: this.wrap("ciLog", ciLog) }),
      ...(head === undefined ? {} : { head: this.wrap("head", head) }),
      ...(httpGet === undefined ? {} : { httpGet: this.wrap("httpGet", httpGet) }),
      ...(changedPaths === undefined
        ? {}
        : { changedPaths: this.wrap("changedPaths", changedPaths) }),
      ...(commitsAfter === undefined
        ? {}
        : { commitsAfter: this.wrap("commitsAfter", commitsAfter) }),
      ...this.wrapAncestry(seams),
      ...this.wrapFetch(fetchOrigin),
      ...(inTag === undefined ? {} : { inTag: this.wrap("inTag", inTag) }),
      ...this.wrapDeploy(seams),
      ...(published === undefined ? {} : { published: this.wrap("published", published) }),
      ...(originCheck === undefined ? {} : { originCheck: this.wrap("originCheck", originCheck) }),
      ...(pastLanding === undefined ? {} : { pastLanding: this.wrap("pastLanding", pastLanding) }),
    };
  }
}

/** The command result of a finished start, else null while its unit runs or none was made. */
function startReply(
  own: StartUnits,
  key: NonNullable<ReturnType<typeof startKeyOf>>,
  unit: string,
  state: ReturnType<typeof startState>,
): CommandResult | null {
  if (state.kind === "ended")
    return { exitCode: 1, stdout: "", stderr: `start unit ${unit} ended with no result\n` };
  if (state.kind !== "result") return null;
  dropStart(own, key);
  const { exitCode, stdout, stderr } = state.result;
  return exitCode === null
    ? { exitCode: 1, stdout, stderr: `start unit ${unit} left no exit code\n${stderr}` }
    : { exitCode, stdout, stderr };
}

/** The session id of a runner call whose first argument is a session reference, else null. */
function sessionIdOf(arg: unknown): string | null {
  if (typeof arg !== "object" || arg === null || !("sessionId" in arg)) return null;
  return typeof arg.sessionId === "string" ? arg.sessionId : null;
}

const withSession = (session: string | null) => (session === null ? {} : { session });

/** What the closed list needs of a connection: its test for a closed state and the key of its names. */
function closedRules(connection: Connection): ClosedRules {
  return {
    isClosed: (card) => isClosedState({ connection }, card.state),
    key: JSON.stringify(connection.states),
  };
}

const closedOf = (connection: Connection | undefined, state: TrackerState): boolean =>
  connection !== undefined && isClosedState({ connection }, state);
