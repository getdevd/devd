import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  type Config,
  DEFAULT_OWNER_PROMPT_RETENTION_DAYS,
  describeConfigError,
  devdHome,
  HQ_MACHINE,
  hqDisk,
  loadConfig,
  loadRepoConfig,
  repoConfigPath,
  standaloneInstall,
  tickEscalation,
} from "../core/config.ts";
import { Deferred } from "../core/deferred.ts";
import { CardRef } from "../core/ids.ts";
import { acquireLock, type Lock } from "../core/locks.ts";
import { JsonlFileLogger, type Logger, type LogRecord } from "../core/log.ts";
import { runCheck } from "../core/owner-need-check.ts";
import { verifierRepository } from "../core/repositories.ts";
import { describeRunError, type RunOutput, run } from "../core/run.ts";
import { keptReadCounts, type Store, storeQueryCounts } from "../core/store.ts";
import { type StoreCallTime, storeCallTimes } from "../core/store-timing.ts";
import { VERSION } from "../core/version.ts";
import { diskPause, readHostDisk, readWorkerDisk } from "../machines/disk.ts";
import { hostLoad } from "../machines/host-load.ts";
import { callerOf } from "../messages/address.ts";
import type { CommitDeployed, Deployment } from "../pmv/landed-env.ts";
import { storedVerifierCriteria } from "../pmv/report.ts";
import { fetchGet } from "../pmv/web-version.ts";
import type { Transport } from "../remote/transport.ts";
import { branchHeadCall, type WorkerClient, workerClient } from "../remote/worker.ts";
import { readPlan } from "../sessions/claude/plan.ts";
import { cleanDoneUnits } from "../sessions/done-cleanup.ts";
import { type LifecycleDeps, recoverSessionsLocked } from "../sessions/lifecycle.ts";
import { idleAfterHold, leftForLimitOf } from "../sessions/limit-quiet.ts";
import { hasLocalSupervisor, supervisedCard } from "../sessions/local-supervisor.ts";
import { machineUsable, reachableMachines } from "../sessions/place.ts";
import type { SessionRunner } from "../sessions/runner.ts";
import { sessionsLock } from "../sessions/spawn.ts";
import { nudgeStalledPrompts } from "../sessions/stalled-prompt.ts";
import { planStep, standaloneLimits } from "../sessions/standalone-slots.ts";
import { runAudit } from "../tick/audit.ts";
import { baseRedPass, tickWorlds } from "../tick/base-red.ts";
import { blockDeciderStep } from "../tick/block-decider.ts";
import { blockerPass } from "../tick/blocker-pass.ts";
import {
  TICK_RETRO_MS,
  TICK_RETRO_READS,
  TickCallError,
  TickCalls,
  tickLimits,
} from "../tick/calls.ts";
import { capabilityStep } from "../tick/capability.ts";
import { capacityStep } from "../tick/capacity.ts";
import { closeBlockedOfDoneCards } from "../tick/close-blocked.ts";
import { dbSafetyDaily } from "../tick/db-safety.ts";
import { endDeadRows } from "../tick/dead-rows.ts";
import { expireDecisions, reviewDecisions } from "../tick/decisions.ts";
import { deployOf } from "../tick/deploy-run.ts";
import { checkHolds, finishLocalLanding } from "../tick/done.ts";
import { requestEmDigest } from "../tick/em-digest.ts";
import { OWNER_TAG } from "../tick/escalate.ts";
import { rotated, saveExitCursors } from "../tick/exit-cursor.ts";
import { lastDeferred, saveDeferred } from "../tick/fair.ts";
import { gapStep } from "../tick/gap.ts";
import { realGroomSeams } from "../tick/groom-seams.ts";
import { groomUnitsFor, realGroomUnits } from "../tick/groom-unit.ts";
import { checkHqUnits } from "../tick/hq-units.ts";
import { PUBLISH_LANDED_CARDS_COMMAND, publishLandedCards } from "../tick/landed-cards.ts";
import { limitProbe } from "../tick/limit-probe.ts";
import { PUBLISH_OPEN_CARDS_COMMAND, publishOpenCards } from "../tick/open-cards.ts";
import { checkOrphans } from "../tick/orphans.ts";
import { remindEmOfOwnerRequests } from "../tick/owner-reminder.ts";
import {
  budgeted,
  type FlagWritten,
  finishProject,
  heldStep,
  messageOf,
  newTally,
  type Opened,
  openProject,
  type PassError,
  recordError,
  type Started,
  startProject,
  type TickCtx,
  type TlWakeRead,
  timed,
} from "../tick/pass.ts";
import { providerLimit } from "../tick/provider-limit.ts";
import { redMainRepair, repairProjectsFirst } from "../tick/red-main-repair.ts";
import { retroDepsOf, retroStep } from "../tick/retro.ts";
import { realRetroReview } from "../tick/retro-review.ts";
import {
  budgetNow,
  produceMaintenance,
  produceOwnShares,
  produceRelease,
  produceStarts,
  resumeAfterVerification,
  type StartCarry,
} from "../tick/rules.ts";
import { backfillStages } from "../tick/stage-backfill.ts";
import { runsAsDevd, selfCommand } from "../tick/start-unit.ts";
import { runSteps, type Step } from "../tick/steps.ts";
import { checkLiveStore } from "../tick/store-check.ts";
import type { CommandResult, TickSeams } from "../tick/types.ts";
import { endVerifierRows } from "../tick/verifier-rows.ts";
import {
  currentVerificationVerdict,
  repairLocalLanding,
  startVerifier,
} from "../tick/verify-landed.ts";
import type { TrackerFactory } from "../trackers/tracker.ts";
import type { CheckResult, CodeHost } from "../vcs/code-host.ts";
import type { GitRunner } from "../vcs/git.ts";
import { startGh } from "../vcs/github.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { machineDepsOf, machineSizeOf } from "./machine-deps.ts";
import { openSessionDeps } from "./sessions.ts";
import { cliTransport, TICK_RULE_VAR } from "./spawn.ts";
import { originRefusal } from "./spec-origin-check.ts";

const USAGE = `usage: devd tick

Runs the lead's loop once, in code, with no model. For each project of the config it reads
\`devd scan --tl <project> --json\` and acts on the Engineers that are gone or blocked: it
resumes one whose process ended (not when it ended less than 60 minutes after such a resume),
raises the review cap and resumes an Engineer blocked on it, and resumes one blocked on a
rebase conflict (once). It stops an Engineer whose card is done and that has been idle for
300 s, starts an Engineer for each ready card until the slot limit refuses, and flags a
landed card that has no closeout after 600 s. It also runs the audit in code: four checks (ready-no-engineer,
blocked-no-ask, stale-message, and a stall check on each running Engineer, TL and EM pane). Each finding
wakes its owner once: the TL for an Engineer, the EM for a TL, the owner for the EM. A line the rules cannot settle is stored as a
tick.flag event.
A flag it cannot settle is queued to the first available eligible level of tick.escalate_to,
subject to the notice cap; owner is always available.
Writes one tick.run event per project. Prints nothing on success.

Runs under the sessions lock: when another devd holds it, tick stores tick.skipped, prints
"tick already running" and exits 0. Exits 1 when the run recorded a tick.error.
`;

/** A tick line has no push tag. A tell to the owner gets BLOCKED unless it has the tag, so the push rules take it. */
export function tagOwnerTell(argv: readonly string[]): readonly string[] {
  const [verb, to, text, ...rest] = argv;
  if (verb !== "tell" || to !== "owner" || text === undefined) return argv;
  if (/^BLOCKED(?:$|[: ])/.test(text.split("\n")[0] ?? "")) return argv;
  return [verb, to, `${OWNER_TAG}${text}`, ...rest];
}

export type Main = (argv: readonly string[], deps: CliDeps) => Promise<number>;

/** Runs a devd command in this process with its output captured, so nothing is printed. */
async function nested(run: Main, deps: CliDeps, argv: readonly string[]): Promise<CommandResult> {
  let stdout = "";
  let stderr = "";
  const exitCode = await run(argv, {
    ...deps,
    out: (t) => {
      stdout += t;
    },
    err: (t) => {
      stderr += t;
    },
  });
  return { exitCode, stdout, stderr };
}

/** A store whose methods run on the real store, as a wrapper may call them. */
function bound(store: Store): Store {
  return new Proxy(store, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** The store, with a session list that is read again only after a write by any connection. */
function sharedSessions(store: Store): Store {
  let list: { stamp: string; rows: ReturnType<Store["listSessions"]> } | null = null;
  // The target is empty, so a property that a caller fixed on the store breaks no proxy rule.
  return new Proxy<Store>(Object.create(null), {
    get(_, prop) {
      const value = Reflect.get(store, prop);
      if (typeof value !== "function") return value;
      if (prop !== "listSessions") return value.bind(store);
      return () => {
        const stamp = store.changeStamp();
        if (list === null || list.stamp !== stamp) list = { stamp, rows: store.listSessions() };
        return [...list.rows];
      };
    },
  });
}

/** The lifecycle deps with each runner watched: `landed.value` turns true when a resume succeeds. */
function watched(life: LifecycleDeps, landed: { landed: boolean }): LifecycleDeps {
  const watch = (runner: SessionRunner): SessionRunner =>
    new Proxy(runner, {
      get(target, prop) {
        const value = Reflect.get(target, prop);
        if (typeof value !== "function") return value;
        if (prop !== "resume") return value.bind(target);
        return async (...args: unknown[]) => {
          const res = await value.apply(target, args);
          if (res.ok) landed.landed = true;
          return res;
        };
      },
    });
  const { runnerFor } = life;
  return {
    ...life,
    runner: watch(life.runner),
    ...(runnerFor === undefined
      ? {}
      : { runnerFor: (machine: string) => watch(runnerFor(machine)) }),
  };
}

/** What one tick pass did: it was skipped because the lock was held, or it ran. */
/** The `tl_wake_read` log line of one slot wake judgment. */
export function tlWakeReadLine(r: TlWakeRead): LogRecord {
  return {
    kind: "tl_wake_read",
    project: r.project,
    base_calls: r.base_calls,
    milestone_calls: r.milestone_projects.length,
    milestone_projects: [...r.milestone_projects],
    duration_ms: r.duration_ms,
    picks: r.picks.map((p) => ({ ...p })),
    chosen: r.chosen,
    groom_held: r.groom_held,
    answered: r.answered.map((a) => ({ ...a })),
    chosen_without_answered:
      r.chosen_without_answered === null ? null : { ...r.chosen_without_answered },
  };
}

type LocalVerifier = { project: string; card: string };

function hasLocalReport(ctx: TickCtx, project: string, card: string, seq: number): boolean {
  const report = ctx.store.landedEventsOfKind(card, "pmv.verdict").at(-1);
  const session = report?.data.session;
  const verifier = typeof session === "string" ? ctx.store.getSession(session) : null;
  return (
    report?.data.seq === seq &&
    verifier?.project === project &&
    verifier.verifier === true &&
    supervisedCard(ctx.store, verifier) === card
  );
}

async function runLocalVerifier(
  ctx: TickCtx,
  { project, card }: LocalVerifier,
  error: CliDeps["err"],
): Promise<PassResult> {
  if (!hasLocalSupervisor(ctx.store, project, card)) {
    error("devd tick: the card has no supervised local Engineer\n");
    return { kind: "ran", failed: true };
  }
  const landing = ctx.store.newestLanding(card);
  const read = storedVerifierCriteria(ctx.store, card);
  if (!read.ok) {
    error(`devd tick: the card's criteria cannot be read: ${read.error}\n`);
    return { kind: "ran", failed: true };
  }
  const wanted = read.value;
  if (landing?.commit == null || wanted.length === 0) {
    error("devd tick: the card needs a recorded landing and verifier criteria\n");
    return { kind: "ran", failed: true };
  }
  const repo = verifierRepository(ctx.config, ctx.store, card, landing);
  if (repo === undefined) {
    error("devd tick: the landing has no verifier repository\n");
    return { kind: "ran", failed: true };
  }
  const verdict = currentVerificationVerdict(ctx.store, card, landing.commit);
  if (verdict === null)
    await startVerifier(ctx, project, card, landing.commit, repo, landing, wanted, "local");
  else if (!hasLocalReport(ctx, project, card, landing.seq)) {
    error("devd tick: the current landing needs a report from its supervised verifier\n");
    return { kind: "ran", failed: true };
  } else if (
    verdict.verdict === "PASS" ||
    // A criterion the verifier could not judge, once waived, holds like a pass.
    (verdict.verdict === "CANNOT_JUDGE" && checkHolds(ctx.store, card, landing.commit))
  ) {
    await finishLocalLanding(ctx, ctx.life.clock, project, card);
  } else {
    const repair = await repairLocalLanding(ctx, project, card, landing.commit, (p, s, message) =>
      resumeAfterVerification(ctx, p, s, message),
    );
    if (!repair) {
      error("devd tick: verification repair needs the local supervisor\n");
      return { kind: "ran", failed: true };
    }
  }
  return { kind: "ran", failed: ctx.failed };
}

/** The groom's unit calls: the real ones, or the test hook when a test gives hooks. */
const groomUnitsOf = (deps: CliDeps) =>
  deps.tick === undefined ? groomUnitsFor(deps.env) : deps.tick.groomUnits;

const MAX_ERROR_LINES = 5;

/** Prints why a pass failed: one line for each of the first errors, then the count left. */
function printPassErrors(deps: CliDeps, config: Config, errors: readonly PassError[]): void {
  if (errors.length === 0) {
    const log = config.log_path ?? join(devdHome(deps.env), "devd.log");
    deps.err(`devd tick: the pass failed; see the log ${log}\n`);
    return;
  }
  for (const e of errors.slice(0, MAX_ERROR_LINES)) {
    const where = e.card ?? (e.project === "" ? null : e.project);
    const first = e.error.split("\n")[0] ?? "";
    deps.err(`devd tick: ${e.stage}${where === null ? "" : ` ${where}`}: ${first}\n`);
  }
  const left = errors.length - MAX_ERROR_LINES;
  if (left > 0) deps.err(`devd tick: ${left} more errors\n`);
}

function exitOfPass(
  deps: CliDeps,
  config: Config,
  result: PassResult,
  errors: readonly PassError[],
): number {
  if (result.kind === "ran" && result.failed) printPassErrors(deps, config, errors);
  return result.kind === "ran" && result.failed ? EXIT_FAIL : EXIT_OK;
}

export type PassResult = { readonly kind: "skipped" } | { readonly kind: "ran"; failed: boolean };

/**
 * Under the critical free-space line of the HQ disk check, the pass writes no event and no row
 * and makes no backup: a write can fail with an I/O error and damage the store. It adds one
 * line to the tick log with the free bytes. Returns true when the pass must stop.
 */
export function pauseForDisk(deps: CliDeps, config: Config): boolean {
  const storePath = config.db_path ?? join(devdHome(deps.env), "devd.db");
  const { paused, free, criticalBytes } = diskPause(
    storePath,
    hqDisk(config),
    deps.tick?.freeBytes,
  );
  if (!paused || free === null) return false;
  new JsonlFileLogger(config.log_path ?? join(devdHome(deps.env), "devd.log"), deps.clock, {
    warnOnce: true,
  }).log({ kind: "tick_disk_pause", free_bytes: free, critical_bytes: criticalBytes });
  const gib = (bytes: number) => Math.round((bytes / 1024 ** 3) * 10) / 10;
  const key = config.machines?.[HQ_MACHINE]?.disk === undefined ? "disk" : "machines.hq.disk";
  deps.err(
    `devd: paused for disk space: ${gib(free)} GiB free, under the limit of ${gib(criticalBytes)} GiB; set ${key}.critical_free_gib to change it\n`,
  );
  return true;
}

/**
 * One pass of the lead's loop under the sessions lock; the same function `devd tick` and the
 * tick stage of `devd poll` run. A held lock stores `tick.skipped`. `run` is the router's `main`.
 */
export async function tickPass(
  deps: CliDeps,
  config: Config,
  life: LifecycleDeps,
  run: Main,
  calls: TickCalls = new TickCalls(life.clock, { limits: tickLimits(config) }),
  localVerifier?: LocalVerifier,
  /** Takes each error that fails the pass, in order, so the caller can print them. */
  errors: PassError[] = [],
): Promise<PassResult> {
  const { store } = life;
  // One pass at a time: the sessions lock is released around each spawn, so it cannot say so.
  mkdirSync(life.lockDir, { recursive: true });
  const pass = await acquireLock(
    join(life.lockDir, "tick.lock"),
    { timeoutMs: 0 },
    { clock: life.clock },
  );
  if (!pass.ok) {
    store.appendEvent("tick.skipped", {});
    return { kind: "skipped" };
  }
  const lock = await sessionsLock(life, 0);
  if (!lock.ok) {
    pass.value.release();
    store.appendEvent("tick.skipped", {});
    return { kind: "skipped" };
  }
  const held: { lock: Lock | null } = { lock: lock.value };
  // A log that cannot be written never stops the pass.
  const logger = new JsonlFileLogger(
    config.log_path ?? join(devdHome(deps.env), "devd.log"),
    deps.clock,
    { warnOnce: true },
  );
  const passStart = life.clock.now();
  const storeBefore = snapshotStoreTimes();
  const queriesBefore = new Map(storeQueryCounts());
  const keptBefore = new Map([...keptReadCounts()].map(([k, v]) => [k, { ...v }]));
  const phases: { step: string; duration_ms: number }[] = [];
  // The id of this pass's beat; a call timed before the beat is written logs null.
  const beat: { id: number | null } = { id: null };
  try {
    const heads = earlyHeads(deps, config);
    const seams = calls.seams(seamsOf(run, deps, config, heads));
    const resumed = { landed: false };
    const ctx: TickCtx = {
      config,
      tracker: calls.tracker(slowListStub(deps.tracker, deps, calls)),
      unlocked: async (body) => {
        held.lock?.release();
        held.lock = null;
        try {
          return await body();
        } finally {
          const again = await sessionsLock(life, calls.lockWaitMs());
          if (again.ok) held.lock = again.value;
          else ctx.lockLost = again.error;
        }
      },
      lockLost: null,
      logger,
      exec: deps.exec,
      machine: machineDepsOf(deps, logger),
      store: sharedSessions(deps.tick?.store?.(bound(store)) ?? store),
      calls,
      // The deadline is inside the watch, so a resume that passed its deadline is not counted.
      life: watched(calls.life(life), resumed),
      version: deps.version ?? VERSION,
      env: deps.env,
      machineSize: machineSizeOf(deps),
      seams,
      escalation: tickEscalation(config),
      // `deps.tick` holds test hooks: a test that gives them runs no groom unless it gives `groom`.
      groom:
        deps.tick === undefined
          ? realGroomSeams(deps, config, devdHome(deps.env), store)
          : deps.tick.groom,
      groomUnits: groomUnitsOf(deps),
      limitProbe: deps.probeReviewer ?? deps.reviewer,
      retro: {
        review:
          deps.tick === undefined
            ? realRetroReview(deps, config, devdHome(deps.env))
            : (deps.tick.retro ?? (async () => ({ ok: false, reason: "no review is set" }))),
      },
      tell: (argv, before, sendAs, kind) =>
        calls.slow(
          "tell",
          cardOfTell(argv),
          "tell",
          () => {
            before?.();
            return (
              deps.tick?.seams?.tell ??
              ((a: readonly string[]) =>
                nested(
                  run,
                  {
                    ...deps,
                    noRecover: true,
                    messageKind: kind,
                    ...(sendAs === undefined ? {} : { sendAs }),
                  },
                  tagOwnerTell(a),
                ))
            )(argv, kind);
          },
          argv.join("\n"),
        ),
      tally: newTally(),
      resumed,
      failed: false,
      errors,
      sweepLog: (r) =>
        logger.log({ kind: "recovery_sweep", version: deps.version ?? VERSION, ...r }),
      triageLog: (r) =>
        logger.log({
          kind: "triage_call",
          sessions: [...r.sessions],
          states: [...r.states],
          outcome: r.outcome,
          duration_ms: r.duration_ms,
        }),
      wakeRead: (r) => logger.log(tlWakeReadLine(r)),
      // One log line per phase, so a slow pass shows which phase used its time.
      phase: (phase, project, ms) => {
        phases.push({ step: project === null ? phase : `${project}/${phase}`, duration_ms: ms });
        logger.log({
          kind: "tick_phase",
          phase,
          ...(project === null ? {} : { project }),
          duration_ms: ms,
        });
      },
    };
    // One log line per outside call, with the step that made it, so a slow step names its call.
    calls.onCall = (c) =>
      logger.log({
        kind: "tick_call",
        beat: beat.id,
        step: c.step,
        call: c.label,
        elapsed_ms: c.ms,
      });
    calls.onTiming = (t) =>
      logger.log({
        kind: "tick_timing",
        beat: beat.id,
        card: t.card,
        call: t.call,
        elapsed_ms: t.ms,
      });
    calls.waitingLanes = lastDeferred(ctx.store).lanes;
    calls.onRefreshFailure = (row, error) =>
      recordError(ctx, row.project ?? "", row.card_id, "card", error);
    deps.tick?.ctx?.(ctx);
    store.beginPassReads();
    try {
      beat.id = store.appendEvent("tick.beat", {});
    } catch (e) {
      recordError(ctx, "", null, "record", e);
    }
    // Written before any step runs, so a pass that never ends still has a record.
    logger.log({ kind: "tick_start", beat: beat.id });
    // Expiry goes before every other rule. When it cannot finish, it is held alone after a few
    // passes in a row and every other step still runs.
    await heldStep(ctx, "expireDecisions", "", () =>
      timed(ctx, "expireDecisions", null, () => expireEnded(ctx, devdHome(deps.env))),
    );
    await heldStep(ctx, "retention", "", () =>
      timed(ctx, "retention", null, () => {
        runRetention(ctx, devdHome(deps.env));
        pruneEventLog(ctx);
      }),
    );
    runDbSafety(ctx, devdHome(deps.env));
    runLiveStoreCheck(ctx);
    if (localVerifier !== undefined) return await runLocalVerifier(ctx, localVerifier, deps.err);
    await orphansThenDeliver(ctx, calls, deps);
    await testDelay(deps, calls);
    await passProjects(ctx, config, calls, deps.tracker);
    saveExitCursors(ctx, calls, Object.keys(config.projects ?? {}).length > 1);
    saveDeferred(ctx, calls);
    return { kind: "ran", failed: ctx.failed };
  } finally {
    store.endPassReads();
    held.lock?.release();
    pass.value.release();
    for (const m of calls.repeatedEnsures())
      logger.log({ kind: "ensure_memo", beat: beat.id, alias: m.alias, requests: m.requests });
    logPass(
      logger,
      beat.id,
      life.clock.now() - passStart,
      phases,
      storeBefore,
      queriesBefore,
      keptBefore,
    );
  }
}

/**
 * The orphan check restores a row the worker still runs, then the delivery wakes it: one pass
 * does both.
 */
async function orphansThenDeliver(ctx: TickCtx, calls: TickCalls, deps: CliDeps): Promise<void> {
  // A worker's box count is known only when this pass's orphan check read it.
  ctx.boxCounts = new Map();
  if (ctx.lockLost === null && !calls.ended())
    await heldStep(ctx, "checkOrphans", "", () =>
      timed(ctx, "checkOrphans", null, () => checkOrphans(ctx)),
    );
  if (ctx.lockLost === null && !calls.ended())
    await heldStep(ctx, "checkHqUnits", "", () =>
      timed(ctx, "checkHqUnits", null, () => checkHqUnits(ctx)),
    );
  await timed(ctx, "deliverPending", null, () => deliverPending(ctx, calls, deps));
}

/** A copy of the store method times, so a pass can report what it added. */
function snapshotStoreTimes(): Map<string, StoreCallTime> {
  return new Map([...storeCallTimes()].map(([k, v]) => [k, { ...v }]));
}

/** Containers whose time is the sum of the steps inside them. */
const CONTAINER_STEPS = new Set(["project", "rules"]);

/** The one line of a pass: its total and the three steps that took the most time. */
function logPass(
  logger: JsonlFileLogger,
  beat: number | null,
  total: number,
  phases: readonly { step: string; duration_ms: number }[],
  storeBefore: ReadonlyMap<string, StoreCallTime>,
  queriesBefore: ReadonlyMap<string, number>,
  keptBefore: ReadonlyMap<string, { calls: number; runs: number }>,
): void {
  const top = phases
    .filter((p) => !CONTAINER_STEPS.has(p.step.split("/").at(-1) ?? ""))
    .toSorted((a, b) => b.duration_ms - a.duration_ms)
    .slice(0, 3);
  const store_top = [...storeCallTimes()]
    .map(([method, t]) => {
      const was = storeBefore.get(method);
      return {
        method,
        calls: t.calls - (was?.calls ?? 0),
        total_ms: Math.round(t.total_ms - (was?.total_ms ?? 0)),
      };
    })
    .filter((m) => m.calls > 0)
    .toSorted((a, b) => b.total_ms - a.total_ms)
    .slice(0, 3);
  // The store queries the pass made, also when they are not among the costliest. A lookup that
  // the pass read answered is no query.
  const queries = (m: string): number =>
    (storeQueryCounts().get(m) ?? 0) - (queriesBefore.get(m) ?? 0);
  const store_queries = {
    cardEventsOfKind: queries("cardEventsOfKind"),
    getSession: queries("getSession"),
    listBlockers: queries("listBlockers"),
    needBlockerStates: queries("needBlockerStates"),
    listSessions: queries("listSessions"),
    endedCards: queries("endedCards"),
    engineerSessionsOfCard: queries("engineerSessionsOfCard"),
    cardsWithOpenAsk: queries("cardsWithOpenAsk"),
  };
  const kept_reads: Record<string, { calls: number; runs: number }> = {};
  for (const [k, v] of keptReadCounts()) {
    const calls = v.calls - (keptBefore.get(k)?.calls ?? 0);
    if (calls > 0) kept_reads[k] = { calls, runs: v.runs - (keptBefore.get(k)?.runs ?? 0) };
  }
  logger.log({
    kind: "tick_pass",
    beat,
    total_ms: Math.max(0, total),
    top,
    store_top,
    store_queries,
    kept_reads,
  });
  // One `store_calls` record per read, whatever its time: `calls` is its store queries.
  for (const [method, count] of Object.entries(store_queries)) {
    const now = storeCallTimes().get(method);
    const was = storeBefore.get(method);
    const total_ms = Math.round((now?.total_ms ?? 0) - (was?.total_ms ?? 0));
    logger.log({
      kind: "store_calls",
      method,
      calls: count,
      total_ms,
      max_ms: Math.min(total_ms, Math.round(now?.max_ms ?? 0)),
    });
  }
}

/** Tick already holds the sessions lock; recovery must not acquire it again. */
export async function deliverPending(
  ctx: Pick<TickCtx, "failed" | "tally" | "store" | "life" | "lockLost" | "sweepLog">,
  calls: Pick<TickCalls, "ended" | "skipSessionRecovery" | "uncheckedSessions">,
  deps: Pick<CliDeps, "env" | "err">,
  only: string | null = null,
  deliverOnly = false,
): Promise<void> {
  if (ctx.lockLost !== null || calls.ended() || calls.skipSessionRecovery) return;
  try {
    for (const warning of await recoverSessionsLocked(
      ctx.life,
      deps.env,
      only,
      () => !calls.ended(),
      calls.uncheckedSessions,
      deliverOnly,
      (addresses, visited) => ctx.sweepLog?.({ addresses, visited }),
    ))
      deps.err(`devd tick: warning: ${warning}\n`);
  } catch (e) {
    // A deferred card read is an ordinary deferral: the resume stays pending for the next pass.
    if (e instanceof Deferred) return;
    recordError(ctx, "", null, "session", e);
  }
}

/** The time between two runs of the retention job. */
const RETENTION_EVERY_MS = 24 * 60 * 60 * 1000;

/** The ms of the last run of the retention job, from its marker file; null when none. */
function lastRetentionRun(marker: string): number | null {
  try {
    const n = Number(readFileSync(marker, "utf8").trim());
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

/**
 * Runs the daily retention job when 24 hours have passed since its last run (the first pass
 * runs it at once). The last run is the time in the marker file in the devd home, which a
 * restart keeps; no event is written. An unreadable config skips the job: a retention of 0
 * must not come from a guess. A throw is a tick.error.
 *
 * There is no long-lived devd process to hold a timer: `devd-poll` is a oneshot systemd
 * timer, so each tick pass is the service loop and its first run is the service start. The
 * marker file is the only state that carries from one pass to the next.
 */
function runRetention(ctx: TickCtx, home: string): void {
  try {
    const now = ctx.life.clock.now();
    const marker = join(home, "retention-last-run");
    const last = lastRetentionRun(marker);
    if (last !== null && now - last < RETENTION_EVERY_MS) return;
    const config = loadConfig(join(home, "config.json"));
    if (!config.ok) return;
    const days = config.value.owner_prompt_retention_days ?? DEFAULT_OWNER_PROMPT_RETENTION_DAYS;
    ctx.store.expireRetention(now, days);
    mkdirSync(home, { recursive: true });
    writeFileSync(marker, String(now));
  } catch (e) {
    recordError(ctx, "", null, "record", e);
  }
}

/** Deletes one bounded batch of old high-volume events; a failure is a tick error. */
function pruneEventLog(ctx: TickCtx): void {
  // A worker holds no full history, and HQ owns the log.
  if (ctx.config.hq !== undefined) return;
  try {
    ctx.store.pruneEvents(ctx.life.clock.now());
  } catch (e) {
    recordError(ctx, "", null, "record", e);
  }
}

/** The daily check and backup of the store; a throw is a tick.error. */
function runDbSafety(ctx: TickCtx, home: string): void {
  try {
    dbSafetyDaily({
      store: ctx.store,
      backupDir: join(home, "backups"),
      now: ctx.life.clock.now(),
      version: ctx.version,
    });
  } catch (e) {
    recordError(ctx, "", null, "record", e);
  }
}

/** The check of the live store file at a fixed interval; a throw is a tick.error. */
function runLiveStoreCheck(ctx: TickCtx): void {
  if (ctx.config.hq !== undefined) return;
  const project = Object.keys(ctx.config.projects ?? {}).sort()[0];
  if (project === undefined) return;
  try {
    checkLiveStore(ctx.store, project);
  } catch (e) {
    recordError(ctx, "", null, "record", e);
  }
}

/** The first card id a `devd tell` argv names; empty when it names none. */
function cardOfTell(argv: readonly string[]): string {
  return argv.join(" ").match(/(?<![A-Za-z0-9-])[A-Z][A-Z0-9]*-\d+(?![A-Za-z0-9-])/)?.[0] ?? "";
}

/** Nudges the TL and EM sessions stuck on a permission prompt; a throw is a tick.error. */
async function nudgePrompts(ctx: TickCtx): Promise<void> {
  try {
    // A read or send that failed is retried next pass and is not a tick error.
    await nudgeStalledPrompts({
      store: ctx.store,
      runner: ctx.life.runner,
      tell: ctx.tell,
      quiet: (row) => leftForLimitOf(ctx, row),
      capIdle: (row, idle) => idleAfterHold({ store: ctx.store, clock: ctx.life.clock }, row, idle),
    });
  } catch (e) {
    recordError(ctx, "", null, "row", e);
  }
}

/**
 * Archives the decisions whose `until` has passed. False when the file may still hold an
 * ended decision; the failure is a tick error.
 */
async function expireEnded(ctx: TickCtx, home: string): Promise<boolean> {
  try {
    const r = await expireDecisions(ctx.store, home, ctx.life.clock);
    if (r.ok) return true;
    recordError(ctx, "", null, "record", `decisions expiry: ${r.error}`);
  } catch (e) {
    recordError(ctx, "", null, "record", e);
  }
  return false;
}

/** Sends the EM the daily decisions review when one is due; a failure is a tick error. */
function askForDecisionsReview(ctx: TickCtx): void {
  try {
    reviewDecisions(ctx.store, devdHome(ctx.env), ctx.life.clock.now());
  } catch (e) {
    recordError(ctx, "", null, "record", e);
  }
}

/** Reminds the EM of the open owner requests when a reminder is due; a failure is a tick error. */
function remindOwnerRequests(ctx: TickCtx, config: Config): void {
  try {
    remindEmOfOwnerRequests(ctx.store, config, ctx.life.clock.now());
  } catch (e) {
    recordError(ctx, "", null, "record", e);
  }
}

/**
 * Runs the hourly gap step, then the step that makes the build cards of missing test
 * environments; a failure is a tick error.
 */
async function gapAudit(ctx: TickCtx, config: Config): Promise<void> {
  try {
    gapStep(ctx.store, config, ctx.life.clock.now());
    await capabilityStep(ctx);
  } catch (e) {
    recordError(ctx, "", null, "record", e);
  }
}

/** Asks the EM for a digest when one is due; a failure is a tick error. */
function askForDigest(ctx: TickCtx, config: Config): void {
  // With the operator split on, the poll's audit loop sends the digest each loop.
  if (ctx.store.operatorOn) return;
  try {
    requestEmDigest(ctx.store, config, ctx.life.clock.now(), ctx.env);
  } catch (e) {
    recordError(ctx, "", null, "record", e);
  }
}

/**
 * Closes the blocked Engineer sessions of Done cards, then stops the unit of each session
 * that ended as done and still runs; a throw is a tick.error.
 */
export async function cleanDone(ctx: TickCtx): Promise<void> {
  try {
    await closeBlockedOfDoneCards(ctx);
    await endDeadRows(ctx);
    endVerifierRows(ctx);
    await cleanDoneUnits({ ...ctx.life, hq: HQ_MACHINE, binHome: homedir() });
  } catch (e) {
    recordError(ctx, "", null, "row", e);
  }
}

/**
 * On a standalone install, reads the Claude plan when the stored one is a day old and stores it.
 * The slot count of the install comes from the stored plan. A failure is a tick error.
 */
async function recordPlan(ctx: TickCtx, config: Config): Promise<void> {
  if (!standaloneInstall(config)) return;
  try {
    await planStep(
      ctx.store,
      ctx.life.clock,
      ctx.planRead ??
        (() =>
          readPlan(ctx.env, {
            clock: ctx.life.clock,
            logger: ctx.logger ?? { log: () => {} },
          })),
    );
  } catch (e) {
    recordError(ctx, "", null, "record", e);
  }
}

/**
 * Refreshes a stale stored plan before the pass starts and gives back the lifecycle deps with
 * the limits of the new plan, so resume admission, the ledger and the room count of the pass
 * all use one slot count. A failed read is left to the pass, which records it as a tick error.
 */
async function withFreshPlan<L extends LifecycleDeps & { readonly logger: Logger }>(
  life: L,
  config: Config,
  deps: CliDeps,
): Promise<L> {
  if (!standaloneInstall(config)) return life;
  try {
    await planStep(life.store, life.clock, () =>
      readPlan(deps.env, { clock: life.clock, logger: life.logger }),
    );
  } catch {
    return life;
  }
  return { ...life, standalone: standaloneLimits(config, life.store, machineSizeOf(deps)) };
}

/** Records the Engineer slots of each machine when they changed; a failure is a tick error. */
function recordCapacity(ctx: TickCtx, config: Config): void {
  try {
    capacityStep(ctx.store, config, ctx.machineSize);
  } catch (e) {
    recordError(ctx, "", null, "record", e);
  }
}

/**
 * Test seam, inert when unset: DEVD_TEST_TRACKER_LIST_DELAY_MS makes the card list that the
 * closeout rule reads wait that many ms, so a real run can use up the rows share in the
 * maintenance phase and nowhere else. The wait shows as the elapsed time of that `tick_call`.
 */
function slowListStub(
  factory: TickCtx["tracker"],
  deps: CliDeps,
  calls: TickCalls,
): TickCtx["tracker"] {
  const ms = Number(deps.env.DEVD_TEST_TRACKER_LIST_DELAY_MS ?? 0);
  if (!(ms > 0)) return factory;
  return (...args) =>
    new Proxy(factory(...args), {
      get: (target, prop) => {
        const value = Reflect.get(target, prop);
        if (typeof value !== "function") return value;
        return async (...a: unknown[]) => {
          if (prop === "cardsInStates" && calls.steps.includes("closeoutHandoff"))
            await deps.clock.sleep(ms);
          return value.apply(target, a);
        };
      },
    });
}

/**
 * Test seam, inert when unset: DEVD_TEST_TICK_DELAY_MS holds back the stage time as `devd poll`
 * does, then waits that many ms, so a real run can use up the rows share before the later steps.
 */
async function testDelay(deps: CliDeps, calls: TickCalls): Promise<void> {
  const ms = Number(deps.env.DEVD_TEST_TICK_DELAY_MS ?? 0);
  if (!(ms > 0)) return;
  calls.holdBack(calls.limits.stageReserveMs);
  await deps.clock.sleep(ms);
}

/**
 * The steps of a pass after the orphan check, one flat list: each runs in its own guard
 * (`runSteps`), and each stops when the lock is lost or, where it needs budget, the pass budget ended.
 */
export function passSteps(
  ctx: TickCtx,
  config: Config,
  calls: TickCalls,
  readTracker: TrackerFactory = ctx.tracker,
): Step[] {
  const live = (): boolean => ctx.lockLost === null;
  const open = (): boolean => live() && !calls.ended();
  const at = (): number => ctx.life.clock.now();
  // Each retro step has its own share: the steps before it in the pass cannot starve it.
  const own = <T>(work: () => Promise<T>): Promise<T> =>
    ctx.calls === undefined
      ? work()
      : ctx.calls.withOwnShare(TICK_RETRO_MS, TICK_RETRO_READS, work);
  // A step that fails in a row is held alone. A project is not held as a whole: each of its
  // rules is a held step of that project. A throw goes on to `runSteps` after it is counted.
  const when = (ok: () => boolean, name: string, body: () => Promise<unknown> | unknown): Step => ({
    name,
    run: async () => {
      if (!ok()) return;
      if (name.startsWith("project:")) await body();
      else
        await heldStep(
          ctx,
          name,
          "",
          async () => body(),
          (e) => {
            throw e;
          },
        );
    },
  });
  const steps: Step[] = [
    // Before every rule that reads a session clock: it stores a hold for a session at its limit
    // and handles the end of a hold, so no rule acts on the old clocks.
    when(open, "providerLimit", () => budgeted(ctx, "providerLimit", () => providerLimit(ctx))),
    when(open, "cleanDone", () => timed(ctx, "cleanDone", null, () => cleanDone(ctx))),
    when(open, "nudgePrompts", () => timed(ctx, "nudgePrompts", null, () => nudgePrompts(ctx))),
    when(live, "recordPlan", () => recordPlan(ctx, config)),
    when(live, "recordCapacity", () => recordCapacity(ctx, config)),
    when(open, "limitProbe", () => budgeted(ctx, "limitProbe", () => limitProbe(ctx))),
    when(live, "askForDigest", () =>
      budgeted(ctx, "askForDigest", () => askForDigest(ctx, config)),
    ),
    when(live, "remindOwnerRequests", () =>
      budgeted(ctx, "remindOwnerRequests", () => remindOwnerRequests(ctx, config)),
    ),
    when(live, "gapAudit", () => budgeted(ctx, "gapAudit", () => gapAudit(ctx, config))),
    // One time: sets the stored stage of each old open card from the tracker, 50 cards a pass.
    when(live, "backfillStages", () =>
      budgeted(ctx, "backfillStages", async () => {
        await backfillStages({
          store: ctx.store,
          clock: ctx.life.clock,
          ...(ctx.logger === undefined ? {} : { logger: ctx.logger }),
          config,
          env: ctx.env,
          factory: readTracker,
        });
      }),
    ),
    when(live, "reviewDecisions", () =>
      budgeted(ctx, "reviewDecisions", () => askForDecisionsReview(ctx)),
    ),
    when(live, "publishOpenCards", () =>
      timed(ctx, "publishOpenCards", null, () => publishOpenCards(ctx)),
    ),
    when(live, "publishLandedCards", () => publishLandedCards(ctx)),
    // A red main gets its one urgent repair card before any start step, so that card ranks first.
    when(live, "redMainRepair", () => redMainRepair(ctx)),
  ];
  // The start phase has no budget gate: a project the budget has cut still records why its start
  // rules did not run (`tick.start-skipped`), and its rules stop by themselves.
  // Every project starts its cards first, then every project runs its maintenance, in the same
  // order: slow maintenance of one project cannot delay the starts of another.
  // A project whose repair card waits for a start goes first: it gets the first free slot.
  const projects = repairProjectsFirst(
    ctx.store,
    config,
    ctx.env,
    ctx.tracker,
    rotated(ctx.store, Object.keys(config.projects ?? {}).sort()),
  );
  const started = new Map<string, Started<StartCarry>>();
  // The release step of every project runs first, on its own share: the cost of the landed
  // cards that wait in the walk cannot take its time. It opens each project's pass and keeps the
  // flags it wrote; the project's start phase goes on with that tally and those flags.
  const opened = new Map<string, { pass: Opened; flags: FlagWritten[] }>();
  calls.setWriters(projects.length);
  steps.push(
    when(live, "releaseFirst", async () => {
      for (const project of projects) {
        if (!live()) return;
        const flags: FlagWritten[] = [];
        const pass = openProject(project, ctx);
        opened.set(project, { pass, flags });
        try {
          await produceRelease(project, ctx, flags);
        } catch (e) {
          recordError(ctx, project, null, "row", e);
        } finally {
          ctx.unsetOpen = undefined;
        }
      }
    }),
  );
  for (const project of projects)
    steps.push(
      when(live, `project:${project}`, async () => {
        const first = opened.get(project);
        opened.delete(project);
        started.set(
          project,
          await timed(ctx, "project", project, () =>
            startProject(project, ctx, (p, c) => produceStarts(p, c, first?.flags), first?.pass),
          ),
        );
      }),
    );
  // The steps with their own share come before every shared maintenance step: the floor that
  // the shared steps of this or an earlier project reach cannot skip them. Like the
  // maintenance steps, this step has only the lock check, and it leaves `started` as it is.
  steps.push(
    when(live, "ownShares", async () => {
      try {
        ctx.store.appendEvent("tick.own-shares", budgetNow(ctx));
      } catch (e) {
        recordError(ctx, "", null, "record", e);
      }
      for (const project of projects) {
        const first = started.get(project);
        if (!live()) return;
        if (first?.carry === undefined) continue;
        ctx.tally = first.tally;
        ctx.unsetOpen = first.unsetOpen;
        try {
          await produceOwnShares(project, ctx, first.carry);
        } catch (e) {
          recordError(ctx, project, null, "row", e);
        } finally {
          ctx.unsetOpen = undefined;
        }
      }
    }),
  );
  // The last phase has no budget gate: a started project always writes its one `tick.run`, and the
  // rules inside it stop by themselves when the budget has ended.
  for (const project of projects)
    steps.push(
      when(live, `maintenance:${project}`, async () => {
        try {
          const first = started.get(project);
          if (first === undefined) return;
          started.delete(project);
          await finishProject(first, ctx, produceMaintenance);
        } finally {
          calls.setWriters(started.size);
        }
      }),
    );
  steps.push(
    when(open, "audit", () => timed(ctx, "audit", null, () => runAudit(ctx))),
    when(live, "blockers", () => {
      // Every project's rows work has ended: the blocker step is not limited by its deadline.
      calls.endRows();
      return budgeted(ctx, "blockers", async () => {
        await blockerPass(ctx);
        // The decider of new blocks starts its unit here: it reads the blocks the pass found.
        try {
          blockDeciderStep(ctx);
        } catch (e) {
          recordError(ctx, "", null, "record", `block decider: ${messageOf(e)}`);
        }
      });
    }),
    when(live, "retro", () =>
      budgeted(ctx, "retro", () => own(() => retroStep(retroDepsOf(ctx), at()))),
    ),
    // Last: a check run on a new main commit may take minutes, and no other step waits for it.
    when(live, "baseRed", () => timed(ctx, "baseRed", null, () => baseRedStep(ctx))),
  );
  return steps;
}

/**
 * The red-base step: each open incident is checked once on a newer main commit, and each
 * released card that no verify has finished since is gated again.
 */
async function baseRedStep(ctx: TickCtx): Promise<void> {
  const worlds = await tickWorlds(ctx, (root) => {
    const loaded = loadRepoConfig(repoConfigPath(root, join(root, ".git")));
    return loaded.ok ? loaded.value : null;
  });
  await baseRedPass(ctx.store, worlds);
}

/** Runs the steps of a pass, each in its own guard. */
export async function passProjects(
  ctx: TickCtx,
  config: Config,
  calls: TickCalls,
  readTracker?: TrackerFactory,
): Promise<void> {
  await runSteps(ctx, passSteps(ctx, config, calls, readTracker));
  if (calls.ended()) {
    recordError(
      ctx,
      "",
      null,
      "row",
      new TickCallError("the pass budget ended; the rest waits for the next pass", true),
    );
  }
}

/** The git reads of a pass: the test seams of `deps`, else the HQ git. */
function gitSeams(deps: CliDeps, config: Config, heads: HeadReads | null): Partial<TickSeams> {
  const given = deps.tick?.seams;
  const git = hqGit(deps, config);
  return {
    clone: given?.clone ?? hqClone(git),
    head: given?.head ?? heads?.head ?? hqHead(git),
    inTag: given?.inTag ?? hqInTag(git),
    deployed: given?.deployed ?? hqCommitDeployed(git),
    installedVersion: given?.installedVersion ?? (() => readInstalledVersion(deps)),
    commitsAfter: given?.commitsAfter ?? hqCommitsAfter(git),
    descends: given?.descends ?? hqDescends(git),
    // A given `descends` without a given `reachable` stays the only answer.
    ...(given?.reachable === undefined && given?.descends !== undefined
      ? {}
      : { reachable: given?.reachable ?? hqReachable(git) }),
    fetchOrigin: given?.fetchOrigin ?? hqFetchOrigin(git),
    changedPaths: given?.changedPaths ?? hqChangedPaths(git),
  };
}

/** The scan of a TL, run as a nested command. */
function scanSeam(
  run: Parameters<typeof nested>[0],
  deps: CliDeps,
): NonNullable<TickSeams["scan"]> {
  return (p, after, batches, carry) =>
    nested(run, deps, [
      "scan",
      "--tl",
      p,
      "--json",
      ...(after === undefined ? [] : ["--exit-after", after]),
      ...(batches === undefined ? [] : ["--exit-batches", String(batches)]),
      ...(carry === undefined || carry.length === 0 ? [] : ["--exit-carry", carry.join(",")]),
    ]);
}

/** One capability check: on HQ in this process, on a worker through its `check-run`. */
async function capabilityCheck(
  deps: CliDeps,
  worker: TickSeams["worker"],
  machine: string,
  command: string,
): Promise<"true" | "false" | "unknown"> {
  try {
    if (machine === HQ_MACHINE) return exitValue(await runCheck(command, deps.clock));
    const res = await worker.checkRun?.(machine, { command });
    if (res === undefined || !res.ok || res.value.result !== "ok") return "unknown";
    return exitValue({ exit: res.value.exit, timedOut: res.value.timed_out });
  } catch {
    return "unknown";
  }
}

/** Exit 0 is `true`, another exit is `false`, and a timeout or no exit is `unknown`. */
function exitValue(o: { exit: number | null; timedOut: boolean }): "true" | "false" | "unknown" {
  if (o.timedOut || o.exit === null) return "unknown";
  return o.exit === 0 ? "true" : "false";
}

/** Runs the capability checks of a machine, one after the other. */
function capabilityRunSeam(
  deps: CliDeps,
  worker: TickSeams["worker"],
): NonNullable<TickSeams["capabilityRun"]> {
  return async (machine, items) => {
    const out: Record<string, "true" | "false" | "unknown"> = {};
    for (const item of items)
      out[item.key] = await capabilityCheck(deps, worker, machine, item.command);
    return out;
  };
}

/** The origin check of a card text, run in the project's checkouts with no output. */
function originSeam(deps: CliDeps, config: Config): NonNullable<TickSeams["originCheck"]> {
  return (_card, project, text) =>
    originRefusal({ ...deps, out: () => {} }, config, devdHome(deps.env), text, project);
}

/** The own-unit start of a session: the test seam, else the real units when the spawn is real. */
function startUnitsOf(
  deps: CliDeps,
  given: Partial<TickSeams> | undefined,
): Pick<TickSeams, "startUnits"> {
  if (given?.startUnits !== undefined) return { startUnits: given.startUnits };
  // No systemd: the start stays a child of the pass.
  if (given?.spawn !== undefined || !runsAsDevd() || Bun.which("systemctl") === null) return {};
  return {
    startUnits: {
      units: realGroomUnits,
      env: { ...deps.env, [TICK_RULE_VAR]: "spawn" },
      exe: selfCommand(),
    },
  };
}

/** The nested commands of a pass: the test seams of `deps`, else `main` in this process. */
function seamsOf(
  run: Parameters<typeof nested>[0],
  deps: CliDeps,
  config: Config,
  heads: HeadReads | null,
): TickSeams {
  const given = deps.tick?.seams;
  const worker = given?.worker ?? hqWorker(deps, config);
  return {
    worker,
    capabilityRun: given?.capabilityRun ?? capabilityRunSeam(deps, worker),
    scan: given?.scan ?? scanSeam(run, deps),
    raiseCap: given?.raiseCap ?? ((c) => nested(run, deps, ["review", "raise-cap", c])),
    spawn:
      given?.spawn ??
      ((argv, cwd) =>
        nested(run, { ...deps, cwd, env: { ...deps.env, [TICK_RULE_VAR]: "spawn" } }, argv)),
    ...startUnitsOf(deps, given),
    ...gitSeams(deps, config, heads),
    originCheck: given?.originCheck ?? originSeam(deps, config),
    httpGet: given?.httpGet ?? fetchGet,
    hostLoad: given?.hostLoad ?? (() => hostLoad.read()),
    hostDisk: given?.hostDisk ?? (() => readHostDisk(devdHome(deps.env))),
    published: given?.published ?? hqPublished(deps, config),
    ciResults: oncePerPass(given?.ciResults ?? hqCiResults(deps, config)),
    ciLog: given?.ciLog ?? hqCiLog(deps, config),
    pastLanding:
      given?.pastLanding ?? hqPastLanding(hqGit(deps, config), () => hqTransport(deps, config)),
  };
}

/** Clones the origin of a repo: its `origin` remote, branch `main`, into a new directory. */
export function hqClone(git: GitRunner): NonNullable<TickSeams["clone"]> {
  const step = async (cwd: string, args: string[]): Promise<string | { out: string }> => {
    const res = await git({ cwd, args, timeoutMs: CLONE_MS });
    if (!res.ok) return `git ${args[0]}: ${res.error}`;
    if (res.value.exitCode !== 0)
      return `git ${args[0]} exited ${res.value.exitCode}: ${res.value.stderr.trim()}`;
    return { out: res.value.stdout.trim() };
  };
  return async (repo, dir, at) => {
    const url = await step(repo, ["remote", "get-url", "origin"]);
    if (typeof url === "string") return url;
    const branch = at?.branch ?? "main";
    const cloned = await step(repo, ["clone", "--branch", branch, "--", url.out, dir]);
    if (typeof cloned === "string") return cloned;
    if (at === undefined) return null;
    const placed = await step(dir, ["checkout", "--detach", at.commit]);
    return typeof placed === "string" ? placed : null;
  };
}

/**
 * The head of a branch on the origin, read with `git ls-remote`, and the tree of that commit.
 * The branch is fetched only when the local repo does not hold the commit yet.
 */
export function hqHead(git: GitRunner): NonNullable<TickSeams["head"]> {
  return hqHeadReads(git).head;
}

/** The head read of a pass, and the start of one listing before a rule asks for it. */
export interface HeadReads {
  readonly head: NonNullable<TickSeams["head"]>;
  readonly start: (repo: string, branch: string) => void;
}

/** On HQ the reads of the deploy branches start now, and nothing waits for them. */
function earlyHeads(deps: CliDeps, config: Config): HeadReads | null {
  if (deps.tick?.seams?.head !== undefined) return null;
  const heads = hqHeadReads(hqGit(deps, config));
  if (config.hq === undefined) startDeployHeads(config, heads);
  return heads;
}

/** Starts one early read for each different repository and branch that a deploy rule will ask for. */
function startDeployHeads(config: Config, heads: HeadReads): void {
  const seen = new Set<string>();
  for (const project of Object.keys(config.projects ?? {})) {
    try {
      const deploy = deployOf(config, project);
      if (deploy === null) continue;
      const key = `${deploy.repo}\n${deploy.branch}`;
      if (seen.has(key)) continue;
      seen.add(key);
      heads.start(deploy.repo, deploy.branch);
    } catch {
      // The rule reads the config again and reports its own error.
    }
  }
}

export function hqHeadReads(git: GitRunner): HeadReads {
  // One `ls-remote` per repository and branch in a pass: each deploy rule that asks for the
  // head of a branch shares it. The fetch below stays at the rule that finds the tree missing.
  const listings = new Map<string, Promise<string | null>>();
  const out = async (cwd: string, args: string[]): Promise<string | null> => {
    const res = await git({ cwd, args, timeoutMs: ANCESTRY_MS });
    if (!res.ok) throw new Error(`git ${args[0]}: ${res.error}`);
    return res.value.exitCode === 0 ? res.value.stdout.trim() : null;
  };
  const list = (repo: string, branch: string): Promise<string | null> => {
    const pending = out(repo, ["ls-remote", "origin", `refs/heads/${branch}`]);
    listings.set(`${repo}\n${branch}`, pending);
    return pending;
  };
  const start = (repo: string, branch: string): void => {
    if (listings.has(`${repo}\n${branch}`)) return;
    // A failed early read raises at the rule that awaits it, not here.
    list(repo, branch).catch(() => {});
  };
  const head: HeadReads["head"] = async (repo, branch, fresh) => {
    const key = `${repo}\n${branch}`;
    const pending = (fresh === true ? undefined : listings.get(key)) ?? list(repo, branch);
    const listed = await pending;
    if (listed === null) throw new Error(`git ls-remote origin ${branch} failed`);
    const commit = listed.split(/\s/)[0] ?? "";
    if (commit === "") return null;
    const treeOf = () => out(repo, ["rev-parse", "--verify", "--quiet", `${commit}^{tree}`]);
    let tree = await treeOf();
    if (tree === null || tree === "") {
      await out(repo, ["fetch", "origin", branch]);
      tree = await treeOf();
    }
    if (tree === null || tree === "") throw new Error(`git has no tree for ${commit}`);
    return { commit, tree };
  };
  return { head, start };
}

/**
 * `read` as one request per repository and commit in a pass: a second caller of the same
 * repository and commit gets that request's own result.
 */
function oncePerPass<T>(read: (repo: string, commit: string, branch: string) => Promise<T>) {
  const sent = new Map<string, Promise<T>>();
  return (repo: string, commit: string, branch: string): Promise<T> => {
    const key = `${repo}\n${commit}\n${branch}`;
    let pending = sent.get(key);
    if (pending === undefined) {
      pending = read(repo, commit, branch);
      sent.set(key, pending);
    }
    return pending;
  };
}

/** The commit the annotated tag `v<version>` points to, peeled; null when the tag is absent. */
/** The longest the tag fetch may take (ms). */
const FETCH_TAGS_MS = 60_000;

async function peeledTagCommit(
  git: GitRunner,
  cwd: string,
  version: string,
): Promise<string | null> {
  const res = await git({
    cwd,
    args: ["rev-parse", "--verify", "-q", `refs/tags/v${version}^{commit}`],
    timeoutMs: ANCESTRY_MS,
  });
  if (!res.ok || res.value.exitCode !== 0) return null;
  const id = res.value.stdout.trim();
  return /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(id) ? id : null;
}

/** The commits of `head` after `since`; null when the repo has no `since` commit. */
export function hqCommitsAfter(git: GitRunner): NonNullable<TickSeams["commitsAfter"]> {
  const count = async (repo: string, range: string): Promise<number | null> => {
    const res = await git({
      cwd: repo,
      args: ["rev-list", "--count", range],
      timeoutMs: ANCESTRY_MS,
    });
    if (!res.ok) throw new Error(`git rev-list: ${res.error}`);
    if (res.value.exitCode !== 0) return null;
    const n = Number(res.value.stdout.trim());
    return Number.isInteger(n) ? n : null;
  };
  return async (repo, head, since) => {
    const range = since === null ? head : `${since}..${head}`;
    const first = await count(repo, range);
    if (first !== null) return first;
    // A commit that is not here yet: fetch once, then look again.
    await git({ cwd: repo, args: ["fetch", "origin"], timeoutMs: FETCH_TAGS_MS });
    return count(repo, range);
  };
}

/** Fetches origin into the repo; throws the fetch error, which is the first line of its stderr. */
export function hqFetchOrigin(git: GitRunner): NonNullable<TickSeams["fetchOrigin"]> {
  return async (repo) => {
    const res = await git({ cwd: repo, args: ["fetch", "origin"], timeoutMs: FETCH_TAGS_MS });
    if (res.ok && res.value.exitCode === 0) return;
    const why = res.ok
      ? res.value.stderr.trim().split("\n")[0] || `exit ${res.value.exitCode}`
      : res.error;
    throw new Error(`git fetch origin failed in ${repo}: ${why}`);
  };
}

/**
 * True when `commit` is an ancestor of `deployed`; null when the repo lacks `commit` or `deployed`
 * after one fetch: a commit that is not here yet is not deployed, not a git error.
 */
export function hqDescends(git: GitRunner): NonNullable<TickSeams["descends"]> {
  const fetched = new Map<string, Promise<unknown>>();
  const known = async (repo: string, id: string) => {
    const res = await git({
      cwd: repo,
      args: ["rev-parse", "--verify", "--quiet", `${id}^{commit}`],
      timeoutMs: ANCESTRY_MS,
    });
    return res.ok && res.value.exitCode === 0;
  };
  const bothKnown = async (repo: string, commit: string, deployed: string) =>
    (await known(repo, deployed)) && (await known(repo, commit));
  return async (repo, commit, deployed) => {
    // A newer commit may not be here yet: fetch once per repo and seam, then look again.
    if (!(await bothKnown(repo, commit, deployed))) {
      const pending =
        fetched.get(repo) ??
        git({ cwd: repo, args: ["fetch", "origin"], timeoutMs: FETCH_TAGS_MS });
      fetched.set(repo, pending);
      await pending;
      if (!(await bothKnown(repo, commit, deployed))) return null;
    }
    const res = await git({
      cwd: repo,
      args: ["merge-base", "--is-ancestor", commit, deployed],
      timeoutMs: ANCESTRY_MS,
    });
    if (!res.ok) throw new Error(`git merge-base: ${res.error}`);
    if (res.value.exitCode === 0) return true;
    if (res.value.exitCode === 1) return false;
    const line = res.value.stderr.trim().split("\n")[0] ?? "";
    throw new Error(
      `git merge-base --is-ancestor failed in ${repo} (commit ${commit}, deployed ${deployed}): exit ${res.value.exitCode}${line === "" ? "" : `: ${line}`}`,
    );
  };
}

/**
 * The commits that `head` holds, from one `git rev-list <head>` (the only call for a known head). Null when the repo lacks `head`
 * after one fetch. Throws when git fails. The caller keeps the set for its pass.
 */
export function hqReachable(git: GitRunner): NonNullable<TickSeams["reachable"]> {
  const list = (repo: string, head: string) =>
    git({ cwd: repo, args: ["rev-list", head], timeoutMs: ANCESTRY_MS });
  const known = async (repo: string, id: string) => {
    const res = await git({
      cwd: repo,
      args: ["rev-parse", "--verify", "--quiet", `${id}^{commit}`],
      timeoutMs: ANCESTRY_MS,
    });
    return res.ok && res.value.exitCode === 0;
  };
  return async (repo, head) => {
    // A known head costs one call. A head that is not here yet may be newer than the clone:
    // fetch once and look again, and only then say whether git failed or the head is unknown.
    for (let attempt = 0; ; attempt++) {
      const res = await list(repo, head);
      if (!res.ok) throw new Error(`git rev-list: ${res.error}`);
      if (res.value.exitCode === 0) return new Set(res.value.stdout.split("\n").filter(Boolean));
      if (await known(repo, head)) throw revListFailed(repo, head, res.value);
      if (attempt === 1) return null;
      await git({ cwd: repo, args: ["fetch", "origin"], timeoutMs: FETCH_TAGS_MS });
    }
  };
}

/** The error of a `git rev-list` that exited non-zero on a head that the repo knows. */
function revListFailed(
  repo: string,
  head: string,
  out: { readonly exitCode: number | null; readonly stderr: string },
): Error {
  const line = out.stderr.trim().split("\n")[0] ?? "";
  return new Error(
    `git rev-list failed in ${repo} (head ${head}): exit ${out.exitCode}${line === "" ? "" : `: ${line}`}`,
  );
}

/** The paths that a landed commit changed against its first parent; throws when git cannot say. */
export function hqChangedPaths(git: GitRunner): NonNullable<TickSeams["changedPaths"]> {
  return async (repo, commit) => {
    const res = await git({
      cwd: repo,
      args: ["diff", "--name-only", "-z", `${commit}^`, commit],
      timeoutMs: ANCESTRY_MS,
    });
    if (!res.ok) throw new Error(`git diff: ${res.error}`);
    if (res.value.exitCode !== 0) throw new Error(`git diff exited ${res.value.exitCode}`);
    return res.value.stdout.split("\0").filter((p) => p !== "");
  };
}

/** Throws the reason of a failed `git fetch --tags`: a missing tag is then not a plain "no tag". */
function failedFetch(got: Awaited<ReturnType<GitRunner>>): void {
  if (got.ok && got.value.exitCode === 0) return;
  const why = got.ok
    ? got.value.stderr.trim().split("\n")[0] || `exit ${got.value.exitCode}`
    : got.error;
  throw new Error(`git fetch --tags failed: ${why}`);
}

/** The commits of `commits` that are ancestors of `tag`; a failed lookup throws. */
async function ancestorsOf(
  git: GitRunner,
  repo: string,
  tag: string,
  commits: readonly string[],
): Promise<string[]> {
  const held: string[] = [];
  for (const commit of commits) {
    const res = await git({
      cwd: repo,
      args: ["merge-base", "--is-ancestor", commit, tag],
      timeoutMs: ANCESTRY_MS,
    });
    // Exit 1 says "not an ancestor". Any other result is a failed lookup.
    if (!res.ok) throw new Error(`git merge-base: ${res.error}`);
    if (res.value.exitCode === 0) held.push(commit);
    else if (res.value.exitCode !== 1)
      throw new Error(`git merge-base exited ${res.value.exitCode}: ${res.value.stderr.trim()}`);
  }
  return held;
}

/**
 * Of some commits, those that are ancestors of the tag `v<version>`; null when it is absent.
 * A missing tag is fetched (`git fetch --tags`) once per seam, then looked up again.
 */
export function hqInTag(git: GitRunner): NonNullable<TickSeams["inTag"]> {
  let fetched: ReturnType<GitRunner> | undefined;
  return async (repo, version, commits) => {
    let tag = await peeledTagCommit(git, repo, version);
    if (tag === null) {
      fetched ??= git({ cwd: repo, args: ["fetch", "--tags"], timeoutMs: FETCH_TAGS_MS });
      const got = await fetched;
      tag = await peeledTagCommit(git, repo, version);
      if (tag === null) failedFetch(got);
    }
    if (tag === null) return null;
    return ancestorsOf(git, repo, tag, commits);
  };
}

/** The first line of what a failed git call said. */
function gitFailure(res: Awaited<ReturnType<GitRunner>>): string {
  if (!res.ok) return res.error.split("\n")[0] ?? res.error;
  return res.value.stderr.trim().split("\n")[0] || `exit ${String(res.value.exitCode)}`;
}

/** One `git fetch` per repo and seam: the failure text, or null when it worked. */
type FetchCache = Map<string, Promise<string | null>>;

function fetchOnce(git: GitRunner, cache: FetchCache, repo: string, args: string[]) {
  let pending = cache.get(repo);
  if (pending === undefined) {
    pending = git({ cwd: repo, args, timeoutMs: FETCH_TAGS_MS }).then((got) =>
      got.ok && got.value.exitCode === 0 ? null : gitFailure(got),
    );
    cache.set(repo, pending);
  }
  return pending;
}

/** The tag `v<version>` as git has it: its peeled commit, absent, or a failure text. */
type TagLook = { readonly at: string } | { readonly absent: true } | { readonly failed: string };

async function lookTag(git: GitRunner, repo: string, version: string): Promise<TagLook> {
  const ref = `refs/tags/v${version}`;
  const exists = await git({
    cwd: repo,
    args: ["show-ref", "--verify", "--quiet", ref],
    timeoutMs: ANCESTRY_MS,
  });
  if (!exists.ok) return { failed: gitFailure(exists) };
  if (exists.value.exitCode === 1) return { absent: true };
  if (exists.value.exitCode !== 0) return { failed: gitFailure(exists) };
  const peeled = await git({
    cwd: repo,
    args: ["rev-parse", "--verify", "-q", `${ref}^{commit}`],
    timeoutMs: ANCESTRY_MS,
  });
  if (!peeled.ok) return { failed: gitFailure(peeled) };
  const id = peeled.value.stdout.trim();
  const valid = peeled.value.exitCode === 0 && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(id);
  return valid ? { at: id } : { failed: `tag ${ref} does not peel to a commit` };
}

/** True when the repo holds `commit`, false when it does not; a failure text otherwise. */
async function holdsCommit(git: GitRunner, repo: string, commit: string) {
  const res = await git({
    cwd: repo,
    args: ["rev-parse", "--verify", "--quiet", `${commit}^{commit}`],
    timeoutMs: ANCESTRY_MS,
  });
  if (res.ok && res.value.exitCode === 0) return true;
  if (res.ok && res.value.exitCode === 1) return false;
  return gitFailure(res);
}

/** The tag `v<version>`, fetched once when it is absent; "no tag" or a failure as a Deployment. */
async function tagOf(
  git: GitRunner,
  fetched: FetchCache,
  repo: string,
  version: string,
): Promise<{ readonly at: string } | Deployment> {
  let tag = await lookTag(git, repo, version);
  if ("absent" in tag) {
    const bad = await fetchOnce(git, fetched, repo, ["fetch", "--tags"]);
    if (bad !== null) return { shown: "unknown", reason: `git failed: ${bad}` };
    tag = await lookTag(git, repo, version);
  }
  if ("absent" in tag) return { shown: "unknown", reason: `no tag v${version}` };
  if ("failed" in tag) return { shown: "unknown", reason: `git failed: ${tag.failed}` };
  return tag;
}

/** The reason `commit` cannot be read in the repo after one fetch, or null when it is there. */
async function commitMissing(
  git: GitRunner,
  fetched: FetchCache,
  repo: string,
  commit: string,
): Promise<string | null> {
  let present = await holdsCommit(git, repo, commit);
  if (present === false) {
    const bad = await fetchOnce(git, fetched, repo, ["fetch", "origin"]);
    if (bad !== null) return `git failed: ${bad}`;
    present = await holdsCommit(git, repo, commit);
  }
  if (present === false) return `commit ${commit} missing from the repo`;
  return present === true ? null : `git failed: ${present}`;
}

/**
 * The one answer to "is `commit` deployed" for the devd installed on HQ: yes when it is an
 * ancestor of the peeled commit of the tag `v<version>`, no when it is not, unknown (with the
 * reason) when git cannot say. A tag that is absent is fetched once per seam (`git fetch --tags`),
 * and so is a commit that is absent (`git fetch origin`), before the answer is "unknown".
 */
export function hqCommitDeployed(git: GitRunner): CommitDeployed {
  const tags: FetchCache = new Map();
  const origins: FetchCache = new Map();
  return async (repo, commit, version) => {
    const tag = await tagOf(git, tags, repo, version);
    if ("shown" in tag) return tag;
    const missing = await commitMissing(git, origins, repo, commit);
    if (missing !== null) return { shown: "unknown", reason: missing };
    const res = await git({
      cwd: repo,
      args: ["merge-base", "--is-ancestor", commit, tag.at],
      timeoutMs: ANCESTRY_MS,
    });
    if (res.ok && res.value.exitCode === 0) return { shown: "yes", tagCommit: tag.at };
    if (res.ok && res.value.exitCode === 1) return { shown: "no", tagCommit: tag.at };
    return { shown: "unknown", reason: `git failed: ${gitFailure(res)}` };
  };
}

/** The version of the devd installed on this host, found on PATH; null when it cannot be read. */
export async function readInstalledVersion(
  deps: Pick<CliDeps, "exec" | "clock">,
): Promise<string | null> {
  const res = await (deps.exec ?? run)(
    {
      cmd: "devd",
      args: ["--version"],
      purpose: "read the installed devd version",
      timeoutMs: 10_000,
    },
    { clock: deps.clock, logger: { log: () => {} } },
  );
  // `devd --version` prints the version, then a `built:` line.
  const text =
    res.ok && res.value.exitCode === 0 ? (res.value.stdout.trim().split("\n")[0] ?? "") : "";
  return text.trim() === "" ? null : text.trim();
}

/** The longest the GitHub release lookup may take (ms). */
const PUBLISHED_MS = 20_000;
type StartGh = typeof startGh;

/** False when GitHub has no release `v<version>`; else true, or throws on a failed lookup. */
function releaseFound(out: RunOutput): boolean {
  if (out.timedOut) throw new Error("gh release view timed out");
  if (out.exitCode === 0) return true;
  if (out.stderr.includes("release not found")) return false;
  throw new Error(`gh release view exited ${out.exitCode}: ${out.stderr.trim()}`);
}

/**
 * True when the GitHub release `v<version>` exists. The repo
 * is `DEVD_RELEASE_REPO`, else `release.repo`; with neither, the check is skipped and counts as published. A missing release is false; any other
 * failed lookup throws.
 */
export function hqPublished(
  deps: Pick<CliDeps, "env" | "clock">,
  config: Pick<Config, "log_path" | "release">,
  start: StartGh = startGh,
): NonNullable<TickSeams["published"]> {
  return async (repo, version) => {
    const slug = deps.env.DEVD_RELEASE_REPO || config.release?.repo;
    if (!slug) return true;
    const logger = new JsonlFileLogger(
      config.log_path ?? join(devdHome(deps.env), "devd.log"),
      deps.clock,
    );
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(deps.env)) if (v !== undefined) env[k] = v;
    const res = await start(
      {
        args: ["release", "view", `v${version}`, "--repo", slug],
        purpose: "tick: gh release view",
        timeoutMs: PUBLISHED_MS,
        cwd: repo,
        env,
      },
      { clock: deps.clock, logger },
    );
    if (!res.ok) throw new Error(`gh release view: ${describeRunError(res.error)}`);
    return releaseFound(res.value);
  };
}

/**
 * A rebase replaces the pushed commit, whether or not the host still holds the old one: the CI
 * results of the head of the branch's PR when that head is another commit and the host holds
 * it, else null.
 */
async function prHeadChecks(
  host: CodeHost,
  commit: string,
  branch: string,
): Promise<CheckResult[] | null> {
  const pr = branch === "" ? null : await host.findPr(branch);
  if (!pr?.ok || pr.value === null || pr.value.headSha === commit) return null;
  const head = await host.checksAt(pr.value.headSha);
  return head.kind === "read" ? head.value : null;
}

/** The GitHub CI results of a pushed commit, read through the code host of `devd ship`. */
export function hqCiResults(
  deps: Pick<CliDeps, "env" | "clock" | "codeHost">,
  config: Pick<Config, "log_path">,
): NonNullable<TickSeams["ciResults"]> {
  return async (repo, commit, branch) => {
    const logger = new JsonlFileLogger(
      config.log_path ?? join(devdHome(deps.env), "devd.log"),
      deps.clock,
    );
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(deps.env)) if (v !== undefined) env[k] = v;
    const host = deps.codeHost({
      clock: deps.clock,
      logger,
      env,
      cwd: repo,
      timeoutMs: () => PUBLISHED_MS,
    });
    const head = await prHeadChecks(host, commit, branch);
    if (head !== null) return head;
    const read = await host.checksAt(commit);
    if (read.kind === "read") return read.value;
    throw new Error(`CI results of ${commit}: ${read.detail}`);
  };
}

/** The log of the job behind a check run, read through the code host of `devd ship`. */
export function hqCiLog(
  deps: Pick<CliDeps, "env" | "clock" | "codeHost">,
  config: Pick<Config, "log_path">,
): NonNullable<TickSeams["ciLog"]> {
  return async (repo, id) => {
    const logger = new JsonlFileLogger(
      config.log_path ?? join(devdHome(deps.env), "devd.log"),
      deps.clock,
    );
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(deps.env)) if (v !== undefined) env[k] = v;
    const host = deps.codeHost({
      clock: deps.clock,
      logger,
      env,
      cwd: repo,
      timeoutMs: () => PUBLISHED_MS,
    });
    if (host.checkLog === undefined) throw new Error("this code host holds no logs");
    const read = await host.checkLog(id);
    if (read.kind === "unreadable") throw new Error(`CI log ${id}: ${read.detail}`);
    return read.value;
  };
}

/** True when the branch holds a commit past the landing commit. A failed lookup throws. */
export function hqPastLanding(
  git: GitRunner,
  transport: () => Transport,
): NonNullable<TickSeams["pastLanding"]> {
  const run = async (repo: string, args: string[]) => {
    const res = await git({ cwd: repo, args, timeoutMs: ANCESTRY_MS });
    if (!res.ok) throw new Error(`git ${args[0]}: ${res.error}`);
    return res.value;
  };
  return async ({ repo, branch, landing, machine, cwd }) => {
    if (machine === HQ_MACHINE) {
      const out = await run(repo, ["rev-list", "--count", `${landing}..${branch}`]);
      if (out.exitCode !== 0)
        throw new Error(`git rev-list exited ${out.exitCode}: ${out.stderr.trim()}`);
      return Number(out.stdout.trim()) > 0;
    }
    const head = await branchHeadCall(transport(), machine, cwd, branch);
    if (!head.ok) throw new Error(`branch head on ${machine}: ${head.error.detail}`);
    if (head.value === null || head.value === landing) return false;
    // Exit 0: the head is in the landing. Exit 1, or 128 for a commit HQ does not hold (unpushed):
    // the branch has a commit past the landing.
    const held = await run(repo, ["merge-base", "--is-ancestor", head.value, landing]);
    return held.exitCode !== 0;
  };
}

/** The longest one ancestry check may take (ms). */
const ANCESTRY_MS = 30_000;

/** The git runner of HQ, with devd's own environment. */
export function hqGit(deps: CliDeps, config: Config): GitRunner {
  const logger = new JsonlFileLogger(
    config.log_path ?? join(devdHome(deps.env), "devd.log"),
    deps.clock,
  );
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(deps.env)) if (v !== undefined) env[k] = v;
  return deps.git({ clock: deps.clock, logger, env });
}

/** The longest the origin lookup or the clone may take (ms). */
const CLONE_MS = 300_000;

/** The transport of HQ to its machines. */
function hqTransport(deps: CliDeps, config: Config): Transport {
  const home = devdHome(deps.env);
  const logger = new JsonlFileLogger(config.log_path ?? join(home, "devd.log"), deps.clock);
  return cliTransport({ logger, home, deps });
}

/** The worker client of HQ, built on the first call from the config machines. */
function hqWorker(deps: CliDeps, config: Config): TickSeams["worker"] {
  let transport: Transport | null = null;
  let client: WorkerClient | null = null;
  const reach = (): Transport => {
    transport ??= hqTransport(deps, config);
    return transport;
  };
  const get = (): WorkerClient => {
    client ??= workerClient(reach(), deps.reads);
    return client;
  };
  return {
    usable: (alias, version) => machineUsable(reach(), config.machines, alias, version),
    probe: async (alias, version) => {
      const machine = config.machines?.[alias];
      if (machine === undefined) return "no-answer";
      const probed = await reachableMachines(reach(), { [alias]: machine }, version);
      return probed.reachable.has(alias)
        ? "ok"
        : probed.stale.has(alias)
          ? "old-version"
          : "no-answer";
    },
    diskUse: async (alias) => {
      const held = await deps.reads?.diskOf(alias);
      if (held !== undefined) return held;
      return readWorkerDisk(reach(), alias);
    },
    publishOpenCards: async (alias, text) => {
      const res = await reach().exec(alias, PUBLISH_OPEN_CARDS_COMMAND, {
        timeoutMs: 10_000,
        stdin: text,
      });
      return res.ok && res.value.exitCode === 0;
    },
    publishLandedCards: async (alias, text) => {
      const res = await reach().exec(alias, PUBLISH_LANDED_CARDS_COMMAND, {
        timeoutMs: 10_000,
        stdin: text,
      });
      return res.ok && res.value.exitCode === 0;
    },
    live: (alias, timeoutMs) => get().live(alias, timeoutMs),
    stopUnit: (alias, id, timeoutMs) => get().stopUnit(alias, id, timeoutMs),
    status: (alias, id) => get().status(alias, id),
    startReceipt: (alias, req, timeoutMs) => {
      const call = get().startReceipt;
      if (call === undefined) throw new Error("start-receipt is not available");
      return call(alias, req, timeoutMs);
    },
    credentialCheck: (alias, req) => {
      const call = get().credentialCheck;
      if (call === undefined) throw new Error("credential-check is not available");
      return call(alias, req);
    },
    checkRun: (alias, req) => {
      const call = get().checkRun;
      if (call === undefined) throw new Error("check-run is not available");
      return call(alias, req);
    },
    baseCheck: (alias, req) => {
      const call = get().baseCheck;
      if (call === undefined) throw new Error("base-check is not available");
      return call(alias, req);
    },
    verifyLive: (alias, card) => {
      const call = get().verifyLive;
      if (call === undefined) throw new Error("verify-live is not available");
      return call(alias, card);
    },
  };
}

/** `devd tick`: one pass of the lead's loop. `run` is the router's `main`. */
export async function tickCommand(
  args: readonly string[],
  deps: CliDeps,
  run: Main,
): Promise<number> {
  const parsed = parseCommand(
    args,
    { "local-verifier": { type: "string" }, project: { type: "string" } },
    z.strictObject({
      "local-verifier": CardRef.optional(),
      project: z.string().min(1).optional(),
    }),
    z.tuple([]),
  );
  if (!parsed.ok) {
    deps.err(`devd tick: ${parsed.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  // Before the store is opened: its open writes a log line, and the pause writes only its own.
  if (pauseForDisk(deps, config.value)) return 0;
  const opened = openSessionDeps(deps, "tick");
  if (!opened.ok) {
    deps.err(`${opened.error}\n`);
    return EXIT_USAGE;
  }
  try {
    const card = parsed.value.flags["local-verifier"];
    const project = parsed.value.flags.project;
    if (card !== undefined || project !== undefined) {
      const caller = callerOf(deps.env, opened.value.store);
      if (
        card === undefined ||
        project === undefined ||
        config.value.hq !== undefined ||
        config.value.projects?.[project] === undefined ||
        !caller.ok ||
        caller.value.kind !== "owner"
      ) {
        deps.err("devd tick: local verification requires a local operator, project, and card\n");
        return EXIT_USAGE;
      }
    }
    const localVerifier =
      card === undefined || project === undefined ? undefined : { project, card };
    const scopedDeps =
      localVerifier === undefined ? deps : { ...deps, localSupervision: localVerifier };
    const errors: PassError[] = [];
    const result = await tickPass(
      scopedDeps,
      config.value,
      await withFreshPlan(opened.value, config.value, deps),
      run,
      undefined,
      localVerifier,
      errors,
    );
    if (result.kind === "skipped") {
      deps.out("tick already running\n");
      return EXIT_OK;
    }
    return exitOfPass(deps, config.value, result, errors);
  } finally {
    opened.value.store.close();
  }
}
