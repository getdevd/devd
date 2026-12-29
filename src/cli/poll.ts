import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { inCallContext } from "../core/call-context.ts";
import { currentCallScope } from "../core/call-scope.ts";
import {
  type Config,
  describeConfigError,
  devdHome,
  HQ_MACHINE,
  loadConfig,
} from "../core/config.ts";
import { ALL_FOLDS } from "../core/folds/all.ts";
import { acquireLock, describeLockError } from "../core/locks.ts";
import { JsonlFileLogger, type Logger } from "../core/log.ts";
import { err } from "../core/result.ts";
import { describeRunError, run, runSync, spawnDetached } from "../core/run.ts";
import { describeStoreError, eventReadCounts, eventRowZod, Store } from "../core/store.ts";
import { foldRecords } from "../core/store-folds.ts";
import { storeCallTimes } from "../core/store-timing.ts";
import { VERSION } from "../core/version.ts";
import { countedProviders } from "../machines/counted-providers.ts";
import { sshReader } from "../machines/outside-use.ts";
import { providerFor } from "../machines/provider.ts";
import { passCloud, sweepMachines } from "../machines/sweep.ts";
import { answerAsks, shadowAsk } from "../poll/answerer.ts";
import { chiefOfStaffPass, trackerReadable } from "../poll/cos-loop.ts";
import { checkDisk } from "../poll/disk-check.ts";
import { tickOffUntil } from "../poll/drill.ts";
import { runGateCheck } from "../poll/gate-drift.ts";
import { checkLogins } from "../poll/login-check.ts";
import { checkMemory } from "../poll/memory-check.ts";
import { ownerChannel } from "../poll/owner-channel.ts";
import { pushOwnerMessages, startOwnerPushLoop } from "../poll/owner-push.ts";
import { listenOwnerReplies, readOwnerReplies } from "../poll/owner-reply.ts";
import { pollOnce } from "../poll/poll.ts";
import { processAlive } from "../poll/retro-solve-claim.ts";
import { startSolveChildren } from "../poll/retro-solve-start.ts";
import { specCapReminders } from "../poll/spec-cap-reminders.ts";
import { noteStoreOpenFailed } from "../poll/store-outage.ts";
import { pruneTelemetry } from "../poll/telemetry-prune.ts";
import { checkTickStall, tellStaleTick } from "../poll/tick-stage.ts";
import { installTimer, uninstallTimer } from "../poll/timer.ts";
import { startWorktreeSweep } from "../poll/worktree-sweep-start.ts";
import { PassReads } from "../remote/pass-reads.ts";
import { workerClient } from "../remote/worker.ts";
import { codexOnce } from "../sessions/codex/once.ts";
import { describeLifecycleError, refreshSessions, USAGE_TOTAL_MS } from "../sessions/lifecycle.ts";
import { idleAfterHold, leftForLimit } from "../sessions/limit-quiet.ts";
import { pruneSessions } from "../sessions/prune.ts";
import { currentProbe } from "../sessions/ref.ts";
import { runnerFor } from "../sessions/remote-runner.ts";
import type { SessionRunner } from "../sessions/runner.ts";
import { tellStalledVerifies } from "../sessions/stalled-verify.ts";
import { tellUnreadAfterWake } from "../sessions/wake.ts";
import { TICK_CALL_DEADLINE_MS, TickCallError, TickCalls, tickLimits } from "../tick/calls.ts";
import { ChangedCards } from "../tick/changed-cards.ts";
import { describeCardError, setCardWriteLogger } from "../trackers/cards.ts";
import { resetTrackerCallTimes, trackerCallTimes } from "../trackers/request-timing.ts";
import { sharedReads, warmConnections } from "../trackers/shared-reads.ts";
import { parseFlags } from "./args.ts";
import { runAskWorker } from "./ask-worker.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE, type PollJobSeams } from "./deps.ts";
import { realProbe } from "./probe.ts";
import { openSessionDeps, projectStages } from "./sessions.ts";
import { cliTransport, spawnCommand } from "./spawn.ts";
import { type Main, pauseForDisk, tickPass } from "./tick.ts";

const USAGE = `usage: devd poll [--install | --uninstall | --listen | --check-tick]

First applies the card moves that sessions stored; a move that fails stays stored and is a
warning on stderr. Then reads the ready cards of each project that has a tracker connection.
Stores one tell to tl:<project> for each card that became ready since the last poll. Starts
no session.
A project the tracker cannot be read for gives the owner one message per outage.
It stops a worker machine with a provider that has had no session for sweep.idle_minutes
(default 30) and has run for 10 minutes, and repairs the recorded power state from the cloud. Machine problems
are warnings on stderr.
It also checks the sessions: a session whose process ended by itself is resumed once; a
second such end is told to its TL (the owner for a TL) and not resumed. Session warnings
go to stderr and do not change the exit code.
Poll resumes no Engineer for a crash or a block: devd tick owns those.
It resumes a gone Engineer only to deliver a pending message.
Then, on HQ only, it runs one pass of devd tick on every poll; the timer interval is tick.interval_seconds
(default 60 s). A pass that throws is a warning on stderr
and a tick.error event. When the newest tick event is more than 600 s old, the owner gets
one tell, and another only after a newer tick event.
A live TL or EM with a message at least 5 minutes old is stopped and resumed with its
unread messages when its tmux pane has shown no output for 5 minutes and no tool is
running (900 s of quiet when the process list cannot be read), even though the Stop hook
never marked it idle. An Engineer is never resumed this way. It is woken at most once per
15 minutes and 3 times per hour. A message still unacked 10 minutes after the first wake
with it is told once to the parent (the EM for a TL when one runs, else the owner); so is
a session at the hourly cap, which is woken no more until it acks a message.
The tick audit checks session panes and uses tick.triage for uncertain cases. Its daily cap
is tick.triage.daily_cap; pane_check_daily_cap is accepted as a legacy setting and has no effect.
Then, on HQ only, it sends each new ask and tell to the owner through the owner_push.transport_url
transport, once each, at most 5 per poll; a message from before the first such poll is not sent.
It then reads the owner's replies from that transport: a reply to a
pushed ask answers it as devd answer does. A message that answers no
open ask is ignored and the owner gets one ACTION: line that lists the open asks.
On HQ only, each poll reads the free space of the disk that holds the devd home. Under 5 GiB
the owner gets one BLOCKED message per low spell; a reading that fails is a warning on stderr.
On a Linux HQ, a poll also reads available memory and the kernel's out-of-memory kill count. Under
memory_low_percent (default 10) available, or when the count rises, the owner gets one BLOCKED
message with a snapshot file of the largest processes.
Then, on HQ only, once an hour, checks the Claude login of HQ and of each worker machine that is
running or has no recorded power state, and tells the owner once per machine and outage when it
is missing. A check that cannot run is a warning on stderr.
Then, on HQ only, once a day (gate_check.interval_hours), checks each project's test gate time
in code, with no model call. When the median is above 90% of the ceiling or grew more than 10%
over 7 days, it files one "Cut the test time" card, unless the last one is still open. It sends no message.
Tells tl:<project> once when an Engineer has shown no activity for 5 minutes and no devd
verify is running for its card.
Tells tl:<project> once about each open follow-up of a finished card, and the owner once
about each that is still open 24 hours later.

Only one poll pass runs at a time: a pass takes locks/poll.lock before it opens the store. A second
pass that finds it held by a live process logs one line and exits 0 at once; a lock left by a dead
process is taken over. Other devd commands never take it.

The whole command shares one budget of 150 s, from its start: the card moves, the tracker read,
the owner stages, the sweep, the session check, the tick pass and the login, prune and gate
stages. The tick pass stops taking rows 15 s before the budget ends, so the login, prune and gate stages
still run. Each call to a machine, a pane, a tracker or a session ends after 30 s. A call that is
late is cancelled and recorded as an error, and a cancelled stage can no longer write to the
store. A stage that is cut off, or that finds the budget used, is a poll.deferred event and a
warning, gives exit code 1, and runs again in the next poll. The command then exits before the
180 s TimeoutStartSec that --install sets. Each stage before the tick is also cut off 60 s
before the end of the budget, so the tick stage always starts with at least 60 s to deliver
pending messages.

--check-tick Tell the owner once when no tick.run happened for 15 minutes. The timer runs it
             on its own schedule, apart from the poll pass. Runs no other stage.
--install    Write and enable a timer that runs devd poll every tick.interval_seconds (default 60 s):
             systemd user units on Linux, launchd agents on macOS.
--uninstall  Disable the timer (and the listener on Linux) and remove their files.
--listen     The owner listener (HQ only): holds owner-reply.lock, loops a 25 s getUpdates and
             stores each press or reply as the poll does, then wakes the session it is for.
             Runs no other stage. --install also writes and starts devd-owner-listen.service
             for it; while it runs, the poll skips its reply stage and logs that.

When no TL session is running, a poll loses nothing and starts nothing: the tell stays
stored until a TL session reads its inbox. The timer needs "loginctl enable-linger <user>"
to run when the owner is logged out. Put NAME=value lines for the api_key_env variables
in ~/.devd/poll.env: the timer does not see the shell environment.
`;

const PollFlags = z.object({
  install: z.boolean().optional(),
  uninstall: z.boolean().optional(),
  listen: z.boolean().optional(),
  "check-tick": z.boolean().optional(),
});

/**
 * The kinds of `ask_worker.kinds` in the config file as it is now, so a kind listed while a pass
 * runs is seen before a reply is stored. A file that cannot be read keeps the pass's own list.
 */
export function liveAskWorkerKinds(home: string, snapshot: Config): readonly string[] {
  const loaded = loadConfig(join(home, "config.json"));
  return (loaded.ok ? loaded.value : snapshot).ask_worker?.kinds ?? [];
}

/** Each listed ask kind goes to the worker: one claim a kind and pass, with its own catch. */
export async function dispatchAskWorker(
  deps: CliDeps,
  config: Config,
  life: { readonly store: Store; readonly runner: Pick<SessionRunner, "once"> },
): Promise<void> {
  if (config.answerer === undefined) return;
  const home = devdHome(deps.env);
  for (const kind of liveAskWorkerKinds(home, config)) {
    try {
      const r = await runAskWorker(
        {
          store: life.store,
          clock: deps.clock,
          runner: life.runner,
          model: config.answerer.model,
          home,
          cwd: deps.cwd,
          worker: `poll:${process.pid}`,
          listedKinds: config.ask_worker?.kinds ?? [],
          kindsNow: () => liveAskWorkerKinds(home, config),
          readFile: deps.readFile,
        },
        { kind },
      );
      if (r.outcome === "failed") deps.err(`devd poll: warning: ask worker: ${r.detail}\n`);
    } catch (e) {
      deps.err(`devd poll: warning: ask worker: ${e instanceof Error ? e.message : e}\n`);
    }
  }
}

/** Checks the sessions as devd sessions does; every problem is a warning on stderr. */
export async function checkSessions(
  deps: CliDeps,
  config: Config,
  refresh: typeof refreshSessions = refreshSessions,
  calls: TickCalls = new TickCalls(deps.clock, { limits: tickLimits(config) }),
  trackerOk = true,
): Promise<void> {
  const opened = openSessionDeps(deps, "poll");
  if (!opened.ok) {
    calls.skipSessionRecovery = true;
    deps.err(`devd poll: sessions not checked: ${opened.error}\n`);
    return;
  }
  // Every runner call of the refresh has a deadline, so one hung
  // machine cannot hold the sessions lock past the pass budget.
  const life = calls.life({
    ...opened.value,
    store: cancellable(opened.value.store),
    usageShareMs: USAGE_TOTAL_MS,
  });
  try {
    // The answerer runs first and has its own catch: it never holds back session recovery.
    if (config.answerer !== undefined) {
      const answered = await answerAsks({
        store: life.store,
        clock: deps.clock,
        runner: life.runner,
        codexRunner: codexOnce({
          clock: deps.clock,
          logger: new JsonlFileLogger(
            config.log_path ?? join(devdHome(deps.env), "devd.log"),
            deps.clock,
          ),
          env: deps.env,
          model: config.answerer.model,
          holds: deps.holds,
        }),
        registry: config.model_registry,
        answerer: config.answerer,
        askWorkerKinds: () => liveAskWorkerKinds(devdHome(deps.env), config),
        projects: Object.keys(config.projects ?? {}),
        home: devdHome(deps.env),
        cwd: deps.cwd,
        readFile: deps.readFile,
      });
      for (const w of answered) deps.err(`devd poll: warning: ${w}\n`);
    }
    await dispatchAskWorker(deps, config, life);
    // The shadow runs after it, with its own catch, and the refresh runs whatever it does.
    if (config.answerer_shadow !== undefined) {
      const shadowed = await shadowAsk({
        store: life.store,
        clock: deps.clock,
        runner: life.runner,
        shadow: config.answerer_shadow,
        connectionOf: (p) => config.projects?.[p]?.connection,
        home: devdHome(deps.env),
        cwd: deps.cwd,
        readFile: deps.readFile,
      });
      for (const w of shadowed) deps.err(`devd poll: warning: ${w}\n`);
    }
    const result = await refreshForTick(refresh, life, deps.env, calls);
    const warnings = result.ok ? result.value.warnings : [describeLifecycleError(result.error)];
    for (const w of warnings) deps.err(`devd poll: warning: ${w}\n`);
    for (const w of await tellStalledVerifies({
      ...life,
      quiet: (row) => leftForLimit(life, row),
      capIdle: (row, idle) => idleAfterHold(life, row, idle),
    }))
      deps.err(`devd poll: warning: ${w}\n`);
    tellUnreadAfterWake(life.store, life.clock);
    await runChiefOfStaff(life, deps, trackerOk);
  } finally {
    opened.value.store.close();
  }
}

/** The audit loop of the chief of staff; a failure is a warning and never stops the poll. */
async function runChiefOfStaff(
  life: Parameters<typeof chiefOfStaffPass>[0]["life"],
  deps: CliDeps,
  trackerOk: boolean,
): Promise<void> {
  const home = devdHome(deps.env);
  try {
    const warnings = await chiefOfStaffPass({
      store: life.store,
      clock: deps.clock,
      home,
      env: deps.env,
      readConfig: () => {
        const loaded = loadConfig(join(home, "config.json"));
        if (!loaded.ok) throw new Error(describeConfigError(loaded.error));
        return loaded.value;
      },
      life,
      trackerOk,
      startChiefOfStaff: (prompt) => startChiefOfStaff(deps, prompt),
    });
    for (const w of warnings) deps.err(`devd poll: warning: ${w}\n`);
  } catch (e) {
    deps.err(`devd poll: warning: chief of staff loop: ${e instanceof Error ? e.message : e}\n`);
  }
}

/** Starts the first session at em with the same code as `devd spawn em`; a failure is a warning. */
async function startChiefOfStaff(deps: CliDeps, prompt: string): Promise<string[]> {
  const lines: string[] = [];
  const code = await spawnCommand(["em", "--prompt", prompt], {
    ...deps,
    out: () => {},
    err: (text) => {
      lines.push(text);
    },
  });
  if (code === 0) return [];
  const first = lines.join("").split("\n")[0]?.trim() ?? "";
  return [`chief of staff not started: ${first === "" ? `spawn exited ${code}` : first}`];
}

/** Carries failed observations into this poll's tick pass. */
async function refreshForTick(
  refresh: typeof refreshSessions,
  life: Parameters<typeof refreshSessions>[0],
  env: CliDeps["env"],
  calls: TickCalls,
): ReturnType<typeof refreshSessions> {
  try {
    const result = await refresh(life, env);
    if (result.ok) {
      for (const id of result.value.unchecked ?? []) calls.uncheckedSessions.add(id);
    } else calls.skipSessionRecovery = true;
    return result;
  } catch (e) {
    calls.skipSessionRecovery = true;
    throw e;
  }
}

/** Runs `body`; a throw is a warning for `stage` on stderr. Returns false on a throw. */
async function guarded(deps: CliDeps, stage: string, body: () => Promise<void>): Promise<boolean> {
  try {
    await body();
    return true;
  } catch (e) {
    deps.err(`devd poll: warning: ${stage}: ${e instanceof Error ? e.message : String(e)}\n`);
    return false;
  }
}

/**
 * The part of the command budget that the login check, the session prune and the gate check
 * keep. Every earlier stage is cut this much before the end, so slow reads cannot defer them.
 */
const LAST_STAGES_RESERVE_MS = 15_000;

/** The part of that reserve the session prune and the gate check keep when the login check runs. */
const PRUNE_GATE_RESERVE_MS = 5_000;

/** The part of that reserve the gate check keeps while the session prune runs. */
const GATE_RESERVE_MS = 3_000;

type StageResult =
  | { readonly kind: "done"; readonly value: unknown }
  | { readonly kind: "deferred" };

/**
 * `store` for a stage: once the call that runs the stage is cancelled, every method throws,
 * so a late result of a cut-off stage cannot write. The scope is the one the late code runs in.
 */
function cancellable(store: Store): Store {
  return new Proxy(store, {
    get: (target, prop) => {
      const value = Reflect.get(target, prop);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if (currentCallScope()?.signal.aborted === true)
          throw new TickCallError(`store.${String(prop)}: the stage was cancelled`);
        return value.apply(target, args);
      };
    },
  });
}

/** Time kept for the tick stage: one 30 s call deadline for delivery and 30 s to finish. */
export const TICK_RESERVE_MS = 60_000;

/**
 * Runs one stage of the command within the shared budget. A stage that starts after the
 * budget, or is cancelled at its end, leaves a `poll.deferred` event and a warning, and the
 * next poll does it again.
 */
async function budgeted(
  deps: CliDeps,
  store: Store,
  calls: TickCalls,
  stage: string,
  body: () => Promise<unknown>,
  reserveMs = 0,
  cutReserveMs = reserveMs,
  logger?: Logger,
  fields: { channel?: "ok" | "off" } = {},
): Promise<StageResult> {
  const defer = (why: string): StageResult => {
    deps.err(`devd poll: warning: ${stage}: deferred to the next poll: ${why}\n`);
    try {
      store.appendEvent("poll.deferred", { stage, reason: why });
    } catch {
      // Nothing else can take the record.
    }
    return { kind: "deferred" };
  };
  if (calls.expired()) return defer("the command budget has ended");
  const room = calls.remainingMs() - reserveMs;
  if (room <= 0) return defer("the rest of the command budget is kept for the last stages");
  const start = calls.clock.now();
  try {
    return {
      kind: "done",
      value: await inCallContext({ step: stage }, () =>
        calls.call(stage, body, calls.remainingMs() - cutReserveMs),
      ),
    };
  } catch (e) {
    if (e instanceof TickCallError) return defer(e.message);
    throw e;
  } finally {
    // One line per stage that ran, with the wall time of this poll's own run.
    try {
      logger?.log({
        kind: "poll_stage",
        stage,
        duration_ms: Math.max(0, calls.clock.now() - start),
        ...fields,
      });
    } catch {
      // A log that cannot be written never changes the poll.
    }
  }
}

/** Records a `tick.error` for a pass that threw; a store that cannot take it is ignored. */
function recordPassError(store: Store, e: unknown): void {
  try {
    store.appendEvent("tick.error", {
      project: "",
      card: null,
      stage: "row",
      error: e instanceof Error ? e.message : String(e),
      version: VERSION,
    });
  } catch {
    // Nothing else can take the record.
  }
}

/** One pass of the tick, with its own session deps. */
async function runTickPass(deps: CliDeps, config: Config, run: Main, calls: TickCalls) {
  if (pauseForDisk(deps, config)) return;
  const opened = openSessionDeps(deps, "tick");
  if (!opened.ok) {
    deps.err(`devd poll: tick not run: ${opened.error}\n`);
    return;
  }
  try {
    const pass = await tickPass(
      deps,
      config,
      { ...opened.value, store: cancellable(opened.value.store) },
      run,
      calls,
    );
    if (pass.kind === "ran" && pass.failed)
      deps.err("devd poll: warning: tick: the pass recorded an error (see tick.error events)\n");
  } finally {
    opened.value.store.close();
  }
}

/**
 * The tick stage: one pass when due, then the stale check. A throw is a warning and, when
 * the store takes it, a `tick.error`; it never changes the exit code or stops a later stage.
 */
async function tickStage(
  deps: CliDeps,
  config: Config,
  store: Store,
  run: Main,
  calls: TickCalls,
): Promise<void> {
  // HQ owns the tick; a worker (a host whose config has hq) has not got the whole history.
  if (config.hq !== undefined) return;
  // Store work is synchronous and no timer can cut it, so the pass stops by itself in time.
  calls.holdBack(calls.limits.stageReserveMs);
  await guarded(deps, "tick", async () => {
    try {
      const off = tickOffUntil(devdHome(deps.env), deps.clock);
      if (off !== null) throw new Error(`drill: tick off until ${off}`);
      await runTickPass(deps, config, run, calls);
    } catch (e) {
      recordPassError(store, e);
      throw e;
    }
  });
  await guarded(deps, "tick", async () => tellStaleTick(store, deps.clock, config));
}

/** The longest the idle sweep may hold up the tick. */
const SWEEP_BOUND_MS = 60_000;

/** Records a sweep event; a store that cannot take it is ignored. */
function recordSweepEvent(store: Store, kind: string, error?: string): void {
  try {
    store.appendEvent(kind, error === undefined ? {} : { error });
  } catch {
    // Nothing else can take the record.
  }
}

/**
 * Stops the worker machines that sit idle; every problem is a warning on stderr. The sweep
 * has `SWEEP_BOUND_MS`: past it the poll writes one `sweep.timeout` and goes on. A late
 * result or a late rejection is ignored.
 */
export async function sweepIdleMachines(config: Config, home: string, store: Store, deps: CliDeps) {
  if (config.machines === undefined) return;
  // A log that cannot be written never stops the sweep.
  const logger = new JsonlFileLogger(config.log_path ?? join(home, "devd.log"), deps.clock, {
    warnOnce: true,
  });
  const warn = (line: string) => deps.err(`devd poll: warning: ${line}\n`);
  let timedOut = false;
  const signal = currentCallScope()?.signal;
  const worker = workerClient(cliTransport({ logger, home, deps }), deps.reads);
  // Only the type needs the local runner: the sweep reads worker machines.
  const local = openSessionDeps(deps, "poll");
  if (!local.ok) warn(`sessions not checked: ${local.error}`);
  const sweep = (async () => {
    try {
      await sweepMachines({
        config,
        store,
        clock: deps.clock,
        providers: deps.providers ?? providerFor,
        cloud: deps.cloud,
        logger,
        exec: deps.exec,
        worker,
        outside: { read: sshReader(cliTransport({ logger, home, deps })) },
        // The sweep reads workers only, so the local runner is never used.
        ...(local.ok
          ? {
              runnerFor: (machine: string) =>
                runnerFor(machine, worker, local.value.runner, deps.clock, (ref) =>
                  currentProbe(store, ref, machine),
                ),
            }
          : {}),
        lockDir: join(home, "locks"),
        abandoned: () => timedOut,
        warn: (line) => {
          if (!timedOut) warn(line);
        },
      });
    } catch (e) {
      if (timedOut) return;
      const message = e instanceof Error ? e.message : String(e);
      recordSweepEvent(store, "sweep.error", message);
      warn(`machines not swept: ${message}`);
    }
  })();
  let cancel: () => void = () => {};
  let abort: () => void = () => {};
  const bound = new Promise<boolean>((resolve) => {
    cancel = deps.clock.timer(SWEEP_BOUND_MS, () => resolve(true));
    abort = () => {
      timedOut = true;
      cancel();
      resolve(true);
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
  try {
    const expired = await Promise.race([sweep.then(() => false), bound]);
    if (expired) {
      timedOut = true;
      recordSweepEvent(store, "sweep.timeout");
      warn(
        signal?.aborted
          ? "machines not swept: the command budget cancelled the sweep"
          : `machines not swept: the sweep took more than ${SWEEP_BOUND_MS / 1000} s`,
      );
    }
  } finally {
    cancel();
    signal?.removeEventListener("abort", abort);
    if (local.ok) local.value.store.close();
  }
}

/** The free disk check of HQ, on HQ only. It needs no project and no tick. */
async function diskStage(config: Config, home: string, store: Store, deps: CliDeps) {
  if (config.hq !== undefined) return;
  await guarded(deps, "disk check", async () =>
    checkDisk({
      store,
      home,
      freeDiskBytes: (deps.probe ?? realProbe).freeDiskBytes,
      warn: (line) => deps.err(`devd poll: warning: ${line}\n`),
    }),
  );
  if ((deps.probe ?? realProbe).platform !== "linux") return;
  await guarded(deps, "memory check", async () => {
    const logger = new JsonlFileLogger(config.log_path ?? join(home, "devd.log"), deps.clock, {
      warnOnce: true,
    });
    await checkMemory({
      store,
      home,
      ...(config.memory_low_percent === undefined ? {} : { lowPercent: config.memory_low_percent }),
      runCommand: async (cmd, args, limits) => {
        const res = await run(
          { cmd, args, purpose: `memory check: ${cmd}`, ...limits },
          { clock: deps.clock, logger },
        );
        if (!res.ok) return { ok: false, error: describeRunError(res.error) };
        if (res.value.timedOut) return { ok: false, error: `${cmd} timed out` };
        if (res.value.exitCode !== 0)
          return { ok: false, error: `${cmd} exited ${res.value.exitCode ?? "by signal"}` };
        return { ok: true, text: res.value.stdout };
      },
      nowMs: () => deps.clock.now(),
      random: () => crypto.randomUUID().slice(0, 8),
      warn: (line) => deps.err(`devd poll: warning: ${line}\n`),
    });
  });
}

/** The hourly Claude login check of HQ and its running workers, on HQ only. */
async function loginStage(config: Config, home: string, store: Store, deps: CliDeps) {
  if (config.hq !== undefined) return;
  await guarded(deps, "login check", async () => {
    const logger = new JsonlFileLogger(config.log_path ?? join(home, "devd.log"), deps.clock);
    await checkLogins({
      store,
      clock: deps.clock,
      config,
      machine: {
        clock: deps.clock,
        logger,
        env: deps.env,
        which: deps.which,
        probe: deps.probe ?? realProbe,
        version: deps.version,
      },
      worker: workerClient(cliTransport({ logger, home, deps }), deps.reads),
      lockDir: join(home, "locks"),
      warn: (line) => deps.err(`devd poll: warning: ${line}\n`),
    });
  });
}

/** The least time between two session prune checks. */
const PRUNE_EVERY_MS = 60 * 60 * 1000;

/** Writes the check of a refused prune, so the hourly clock counts it. */
function recordFailedPrune(store: Store, e: unknown): void {
  const error = e instanceof Error ? e.message : String(e);
  store.appendEvent("sessions.prune-checked", { count: 0, failed: true, error });
}

/**
 * On HQ only: the telemetry prune on every poll, then the hourly session prune. The clock is the newest `sessions.prune-checked`
 * event, failed or not; a check that throws writes one with `failed: true`, so a refusal
 * is tried again after an hour, not on every poll.
 */
async function pruneStage(config: Config, home: string, store: Store, deps: CliDeps) {
  if (config.hq !== undefined) return;
  // Every poll, not hourly: the old telemetry rows go in a few polls, a bounded batch each.
  await pruneTelemetry({
    store,
    logger: new JsonlFileLogger(config.log_path ?? join(home, "devd.log"), deps.clock, {
      warnOnce: true,
    }),
    warn: (line) => deps.err(`devd poll: warning: ${line}\n`),
    pause: (ms) => deps.clock.sleep(ms),
  });
  await guarded(deps, "session prune", async () => {
    const last = Math.max(0, ...store.eventsOfKind("sessions.prune-checked").map((e) => e.at));
    if (last > 0 && deps.clock.now() - last < PRUNE_EVERY_MS) return;
    const logger = new JsonlFileLogger(config.log_path ?? join(home, "devd.log"), deps.clock);
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(deps.env)) if (v !== undefined) env[k] = v;
    const runner = deps.git({ clock: deps.clock, logger, env });
    let found: Awaited<ReturnType<typeof pruneSessions>>;
    try {
      found = await pruneSessions(store, deps.clock, runner);
      if (found.ids.length > 0) store.deleteSessions(found.ids, found.olderThan);
    } catch (e) {
      // A refused prune is checked too, so the next poll does not repeat it within the hour.
      recordFailedPrune(store, e);
      throw e;
    }
    store.appendEvent("sessions.prune-checked", { count: found.ids.length });
  });
}

/** The command that starts this devd again: the binary, plus the script when run from source. */
function selfCommand(): string[] {
  const source = process.argv[1]?.endsWith(".ts") === true;
  return [process.execPath, ...(source ? [resolve(process.argv[1] ?? "src/cli/main.ts")] : [])];
}

const SETENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Starts one long job of the poll so that it outlives the pass. On Linux the job is a systemd
 * user unit of its own (a process left in the cgroup of the poll service ends with the service);
 * the pass waits only for the start. Each variable goes by name, so no value is in the arguments.
 * On macOS the job is a detached process that the poll releases. The job records its own process,
 * so no pid is given for a unit. A unit that does not start throws.
 */
function startPollJob(
  name: string,
  cmd: readonly string[],
  o: { readonly env: Record<string, string>; readonly cwd: string },
  seams: PollJobSeams = {},
): { readonly pid: number | null } {
  if ((seams.platform ?? process.platform) === "darwin") {
    const child = (seams.spawn ?? spawnDetached)(cmd, o);
    child.unref();
    return { pid: child.pid };
  }
  const unit = `devd-poll-${name}-${crypto.randomUUID().slice(0, 8)}`;
  const args = [
    "systemd-run",
    "--user",
    "--unit",
    unit,
    "--collect",
    "--same-dir",
    // Type=exec: systemd-run reports a program that cannot start, not only a unit that was queued.
    "--property=Type=exec",
    ...Object.keys(o.env)
      .filter((k) => SETENV_NAME.test(k))
      .flatMap((k) => ["--setenv", k]),
    "--",
    ...cmd,
  ];
  const res = (seams.run ?? runSync)(args, { env: o.env, cwd: o.cwd, timeoutMs: 30_000 });
  if (res.exitCode !== 0) throw new Error(`systemd-run did not start ${unit}`);
  return { pid: null };
}

/**
 * Starts the slow loop of each queued retro period as a detached child, on HQ only. The child is
 * `devd retro solve --once`; it holds neither the tick lock nor the sessions lock.
 */
async function retroSolveStage(config: Config, store: Store, deps: CliDeps) {
  if (config.hq !== undefined) return;
  await guarded(deps, "retro solve", async () => {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(deps.env)) if (v !== undefined) env[k] = v;
    startSolveChildren({
      store,
      config,
      alive: deps.retroSolve?.alive ?? processAlive,
      start:
        deps.retroSolve?.start ??
        ((extra) =>
          startPollJob(
            "retro-solve",
            [...selfCommand(), "retro", "solve", "--once"],
            { env: { ...env, ...extra }, cwd: deps.cwd },
            deps.pollJob,
          )),
      warn: (line) => deps.err(`devd poll: warning: ${line}\n`),
    });
  });
}

/**
 * Starts `devd worktree sweep --once` as a detached child once an hour, on HQ only. The child
 * holds neither the tick lock nor the sessions lock while the poll goes on.
 */
async function worktreeSweepStage(config: Config, store: Store, deps: CliDeps) {
  if (config.hq !== undefined) return;
  await guarded(deps, "worktree sweep", async () => {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(deps.env)) if (v !== undefined) env[k] = v;
    startWorktreeSweep({
      store,
      clock: deps.clock,
      alive: deps.worktreeSweep?.alive ?? processAlive,
      start:
        deps.worktreeSweep?.start ??
        ((token) =>
          startPollJob(
            "worktree-sweep",
            [...selfCommand(), "worktree", "sweep", "--once", "--run", token],
            { env, cwd: deps.cwd },
            deps.pollJob,
          )),
      warn: (line) => deps.err(`devd poll: warning: ${line}\n`),
    });
  });
}

/** The daily gate-time check, on HQ only. A check that throws writes no `gate.checked`. */
async function gateCheckStage(config: Config, store: Store, deps: CliDeps) {
  if (config.hq !== undefined) return;
  await guarded(deps, "gate check", async () => {
    await runGateCheck({
      store,
      clock: deps.clock,
      config,
      env: deps.env,
      tracker: deps.tracker,
      warn: (line) => deps.err(`devd poll: warning: ${line}\n`),
    });
  });
}

/** The owner stages' dependencies. Tick handles delivery after replies are stored. */
function ownerDepsOf(deps: CliDeps, config: Config, store: Store, home: string) {
  const warn = (line: string) => deps.err(`devd poll: warning: ${line}\n`);
  return {
    store,
    clock: deps.clock,
    config,
    env: deps.env,
    fetch: deps.ownerFetch,
    lockDir: join(home, "locks"),
    warn,
  };
}

/** `devd poll --listen`: the always-on reader of the owner's replies over the HTTP transport. */
export async function listenCommand(
  deps: CliDeps,
  stopped: () => boolean = () => false,
): Promise<number> {
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  if (config.value.hq !== undefined) {
    deps.err("devd poll --listen: only HQ reads the owner's replies\n");
    return EXIT_USAGE;
  }
  if (config.value.owner_push?.transport_url === undefined) {
    deps.out("no owner transport configured\n");
    return EXIT_OK;
  }
  const opened = Store.openIn(home, config.value, deps.clock);
  if (!opened.ok) {
    deps.err(`devd poll: ${describeStoreError(opened.error)}\n`);
    return EXIT_USAGE;
  }
  const store = opened.value;
  try {
    const own = ownerDepsOf(deps, config.value, store, home);
    // The push loop sends the messages to the owner while the long poll waits.
    const pushing = startOwnerPushLoop(own);
    let ended: Awaited<ReturnType<typeof listenOwnerReplies>>;
    try {
      ended = await listenOwnerReplies(own, stopped);
    } finally {
      await pushing.end();
    }
    if (ended === "held") {
      deps.err("devd poll --listen: another listener holds owner-reply.lock\n");
      return EXIT_FAIL;
    }
    return EXIT_OK;
  } finally {
    store.close();
  }
}

/** Handles --install, --uninstall and --listen. Returns null for a plain poll. */
async function timerCommand(args: readonly string[], deps: CliDeps): Promise<number | null> {
  const flags = parseFlags(
    args,
    {
      install: { type: "boolean" },
      uninstall: { type: "boolean" },
      listen: { type: "boolean" },
      "check-tick": { type: "boolean" },
    },
    PollFlags,
  );
  const given = [
    flags.ok && flags.value.install,
    flags.ok && flags.value.uninstall,
    flags.ok && flags.value.listen,
    flags.ok && flags.value["check-tick"],
  ];
  if (!flags.ok || given.filter(Boolean).length > 1) {
    deps.err(USAGE);
    return EXIT_USAGE;
  }
  if (flags.value.install) return installTimer(deps);
  if (flags.value.uninstall) return uninstallTimer(deps);
  if (flags.value.listen) return listenCommand(deps);
  if (flags.value["check-tick"]) return checkTickCommand(deps);
  return null;
}

/** `devd poll --check-tick`: tells the owner once when the tick has stalled. HQ only. */
function checkTickCommand(deps: CliDeps): number {
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  // A worker has not got the tick history, so it has nothing to check.
  if (config.value.hq !== undefined) return EXIT_OK;
  const opened = Store.openIn(home, config.value, deps.clock);
  if (!opened.ok) {
    deps.err(`devd poll --check-tick: ${describeStoreError(opened.error)}\n`);
    return EXIT_FAIL;
  }
  try {
    checkTickStall(opened.value, deps.clock);
    return EXIT_OK;
  } finally {
    opened.value.close();
  }
}

type Report = Awaited<ReturnType<typeof pollOnce>>;

/** Prints the per-project lines and returns the exit code. */
function reportProjects(deps: CliDeps, report: Report, start: number, causes: string[]): number {
  let code = start;
  if (report.projects.length === 0) {
    deps.out("no projects to poll\n");
    return code;
  }
  for (const p of report.projects) {
    const failed = [...(p.kind === "read" ? p.failedTells : []), ...p.followups.failed];
    if (p.kind === "unreadable") {
      code = EXIT_FAIL;
      causes.push(`project ${p.project} is unreadable`);
      deps.out(`${p.project}: failed: ${describeCardError(p.error)}\n`);
    } else {
      deps.out(`${p.project}: ${p.told} told\n`);
    }
    const { told, ownerTold } = p.followups;
    if (told + ownerTold > 0) {
      deps.out(`${p.project}: follow-ups: ${told} told, ${ownerTold} to owner\n`);
    }
    for (const f of failed) {
      code = EXIT_FAIL;
      causes.push(`project ${p.project} could not tell ${f.card}`);
      deps.err(`devd poll: ${p.project}: could not tell ${f.card}: ${f.detail}\n`);
    }
  }
  return code;
}

export async function pollCommand(
  args: readonly string[],
  deps: CliDeps,
  run: Main,
): Promise<number> {
  const timer = await timerCommand(args, deps);
  if (timer !== null) return timer;
  // Every tracker of this poll shares its reads per connection (see shared-reads.ts).
  resetTrackerCallTimes();
  deps = { ...deps, tracker: sharedReads(deps.tracker) };
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  // The pass reads its limits from the file as it is now; each pass is a fresh process.
  const calls = new TickCalls(deps.clock, { limits: tickLimits(config.value) });
  // One poll pass at a time, taken before the store is touched. The kernel frees the lock when
  // its holder dies, so a lock left by a dead process is taken over. Only a pass takes it.
  // Test seam: a test of the stages under overlapping passes turns the lock off in its env.
  if (deps.env.DEVD_TEST_POLL_LOCK === "off") return pollPass(deps, run, calls, home, config.value);
  mkdirSync(join(home, "locks"), { recursive: true });
  const single = await acquireLock(
    join(home, "locks", "poll.lock"),
    { timeoutMs: 0 },
    { clock: deps.clock, label: "poll" },
  );
  if (!single.ok) {
    deps.err(
      `devd poll: another poll pass holds poll.lock (${describeLockError(single.error)}); exiting\n`,
    );
    return EXIT_OK;
  }
  try {
    return await pollPass(deps, run, calls, home, config.value);
  } finally {
    single.value.release();
  }
}

/** One poll pass; the caller holds `poll.lock`. */
async function pollPass(
  deps: CliDeps,
  run: Main,
  calls: TickCalls,
  home: string,
  config: Config,
): Promise<number> {
  const opened = Store.openIn(home, config, deps.clock);
  if (!opened.ok) {
    // The store holds no count of its own failure: a file in the devd home does.
    if (config.operator?.enabled === true) noteStoreOpenFailed(home, deps.clock.now());
    deps.err(`devd poll: ${describeStoreError(opened.error)}\n`);
    return EXIT_USAGE;
  }
  const store = opened.value;
  const stageLogger = new JsonlFileLogger(config.log_path ?? join(home, "devd.log"), deps.clock, {
    warnOnce: true,
  });
  stageLogger.log({
    kind: "message",
    level: "info",
    text: `store open: ${store.durabilityLine()}`,
  });
  setCardWriteLogger(stageLogger);
  const passStart = deps.clock.now();
  const reads = passReadsOf(deps, home, store, stageLogger);
  const providers = countedProviders(
    deps.providers ?? providerFor,
    () => reads.count("kept"),
    () => reads.count("other"),
  );
  deps = {
    ...deps,
    reads,
    providers,
    // The session check and the sweep share one read of the cloud states in a pass.
    cloud: passCloud(config, providers, {
      clock: deps.clock,
      logger: stageLogger,
      exec: deps.exec,
      store,
    }),
  };
  // The cloud read starts now and no stage waits for it; the first stage that needs it awaits it.
  void deps.cloud?.().catch(() => undefined);
  // Every machine is asked for its snapshot at once, before any stage; the stages read it.
  void inCallContext({ step: "snapshot" }, () => reads.prefetch(runningWorkers(config, store)));
  try {
    let code = EXIT_OK;
    // What made the exit code 1, named in the last line on stderr.
    const causes: string[] = [];
    const fail = (cause: string) => {
      code = EXIT_FAIL;
      if (!causes.includes(cause)) causes.push(cause);
    };
    // The command-wide budget began before initialization; the service is killed at 180 s.
    // A stage that was cancelled can no longer write through this store.
    const live = cancellable(store);
    // Card reads of unchanged cards are answered from the store (see changed-cards.ts).
    calls.cardCache = new ChangedCards(
      store,
      deps.clock,
      passStart,
      config.tick?.cache_audit_minutes,
      config.tick?.cache_audit_reads,
    );
    const tracker = calls.tracker(deps.tracker);
    // The first tracker reads of every connection start together; the stages find them kept
    // or in flight, so the connections are not read one after the other.
    void warmConnections(config, deps.env, tracker);
    // Runs a stage inside the shared budget. True when it ran and its body returned true;
    // a stage that is cut off, or finds the budget used, is a recorded deferral.
    // A stage before the tick keeps TICK_RESERVE_MS for it, which is more than the last stages need.
    let beforeTick = true;
    const stage = async (
      name: string,
      body: () => Promise<unknown>,
      reserveMs = beforeTick ? TICK_RESERVE_MS : LAST_STAGES_RESERVE_MS,
      cutReserveMs = reserveMs,
      fields: { channel?: "ok" | "off" } = {},
    ): Promise<boolean> => {
      if (name === "tick") beforeTick = false;
      const r = await budgeted(
        deps,
        store,
        calls,
        name,
        body,
        reserveMs,
        cutReserveMs,
        stageLogger,
        fields,
      );
      if (r.kind === "deferred") {
        fail(`stage ${name} was cancelled or deferred`);
        return false;
      }
      return r.value !== false;
    };
    if (
      !(await stage("projectStages", () =>
        guarded(deps, "projectStages", () =>
          projectStages({ ...deps, tracker }, live, "poll", deps.tracker),
        ),
      ))
    )
      fail("stage projectStages failed");
    await stage("spec cap reminders", () =>
      guarded(deps, "spec cap reminders", async () => {
        specCapReminders(live, deps.clock);
      }),
    );
    let report: Awaited<ReturnType<typeof pollOnce>> | null = null;
    const polled = await stage("pollOnce", () =>
      guarded(deps, "pollOnce", async () => {
        report = await pollOnce({
          store: live,
          clock: deps.clock,
          config: config,
          env: deps.env,
          tracker,
        });
      }),
    );
    if (!polled) fail("stage pollOnce failed");
    if (
      !(await stage("checkSessions", () =>
        guarded(deps, "checkSessions", () =>
          checkSessions(deps, config, refreshSessions, calls, polled && trackerReadable(report)),
        ),
      ))
    )
      fail("stage checkSessions failed");
    const ownerDeps = ownerDepsOf(deps, config, live, home);
    // Owner stages run first, so a slow tick cannot delay the owner in this pass.
    if (config.hq === undefined) {
      const channel = ownerChannel(ownerDeps).state;
      await stage(
        "owner push",
        () => guarded(deps, "owner push", () => pushOwnerMessages(ownerDeps)),
        undefined,
        undefined,
        { channel },
      );
      await stage(
        "owner reply",
        () => guarded(deps, "owner reply", () => readOwnerReplies(ownerDeps)),
        undefined,
        undefined,
        { channel },
      );
    }
    await stage("disk check", () => diskStage(config, home, live, deps));
    // The sweep runs before the tick: a slow tick cannot block a VM stop.
    await stage("sweep", () => sweepIdleMachines(config, home, live, deps));
    // The hold is freed here, not in the stage, which a late tick leaves behind.
    // The tick is not started in the reserve. Its pass stops by itself at the reserve, and a row in
    // flight may end inside it, so the stage timer does not cut it there.
    // The audit of the card cache follows the tick in the same stage: events only, and its
    // reads count against the read cap.
    await stage(
      "tick",
      async () => {
        const ran = await tickStage(deps, config, live, run, calls);
        await calls.auditCache();
        return ran;
      },
      LAST_STAGES_RESERVE_MS,
      0,
    );
    calls.holdBack(0);
    // The login check may use the reserve, except the part kept for the prune and the gate check.
    await stage("login check", () => loginStage(config, home, live, deps), PRUNE_GATE_RESERVE_MS);
    await stage("session prune", () => pruneStage(config, home, live, deps), GATE_RESERVE_MS);
    await stage("gate check", () => gateCheckStage(config, live, { ...deps, tracker }), 0);
    await stage("retro solve", () => retroSolveStage(config, live, deps), 0);
    await stage("worktree sweep", () => worktreeSweepStage(config, live, deps), 0);
    if (report !== null) code = reportProjects(deps, report, code, causes);
    if (code === EXIT_FAIL && causes.length > 0)
      deps.err(`devd poll: exit 1: ${causes.join("; ")}\n`);
    return code;
  } finally {
    try {
      calls.cardCache?.report(store);
    } catch {
      // A note that cannot be written is only a missing event.
    }
    refreshFolds(store, stageLogger);
    logPassCalls(stageLogger, reads, deps.clock.now() - passStart);
    logStoreCalls(stageLogger);
    logTrackerCalls(stageLogger);
    logEventsRead(stageLogger);
    setCardWriteLogger(undefined);
    store.close();
  }
}

/** The workers the store shows as running: every machine but HQ that is not recorded stopped. */
function runningWorkers(config: Config, store: Store): string[] {
  const power = new Map(store.listMachinePower().map((r) => [r.machine, r.state]));
  return Object.keys(config.machines ?? {}).filter(
    (alias) => alias !== HQ_MACHINE && (power.get(alias) ?? "running") === "running",
  );
}

/** The longest one snapshot of a machine may take, as for every other outside call of a pass. */
const SNAPSHOT_MS = TICK_CALL_DEADLINE_MS;

/** The reads of this pass: one snapshot per machine, shared by every stage. */
function passReadsOf(
  deps: CliDeps,
  home: string,
  store: Store,
  logger: JsonlFileLogger,
): PassReads {
  const base = workerClient(cliTransport({ logger, home, deps }));
  return new PassReads({
    fetch: (machine, lines, timeoutMs, since) =>
      base.snapshot?.(machine, lines, timeoutMs, since) ??
      Promise.resolve(err({ kind: "unknown-verb", detail: "this worker client has no snapshot" })),
    timeoutMs: SNAPSHOT_MS,
    // Each session's turns are read from its newest stored turn, as the single read does.
    sinceOf: (machine) => {
      const since: Record<string, number> = {};
      for (const row of store.runningSessions()) {
        if (row.machine !== machine) continue;
        const at = store.newestTurnAt(row.session_id);
        if (at !== null) since[row.session_id] = at;
      }
      return since;
    },
    onOlder: (machine) =>
      logger.log({
        kind: "message",
        level: "warn",
        text: `machine ${machine}: its devd does not know the snapshot command; its facts are read one by one in this pass`,
      }),
  });
}

/** The one `pass_calls` line of a pass: wall time, outside calls by class, first read of each worker. */
function logPassCalls(logger: Logger, reads: PassReads, wallMs: number): void {
  try {
    const counts = reads.counts();
    for (const t of trackerCallTimes().values()) counts.tracker += t.calls;
    logger.log({
      kind: "pass_calls",
      wall_ms: Math.max(0, Math.round(wallMs)),
      ...counts,
      workers: [...reads.firstReads()].map(([machine, first_read]) => ({ machine, first_read })),
    });
  } catch {
    // A log that cannot be written never changes the poll.
  }
}

/**
 * Brings every stored fold up to date, so a later read applies only the events written
 * after this poll, then logs one `fold` record per fold and each fold note of this process.
 */
function refreshFolds(store: Store, logger: Logger): void {
  for (const def of ALL_FOLDS) {
    try {
      store.fold(def);
    } catch (e) {
      logger.log({
        kind: "message",
        level: "warn",
        text: `fold ${def.name}: ${e instanceof Error ? e.message : String(e)}`,
      });
    }
  }
  try {
    const { stats, notes } = foldRecords();
    for (const note of notes) logger.log(note);
    for (const [name, f] of stats) {
      logger.log({
        kind: "fold",
        name,
        calls: f.calls,
        rows: f.rows,
        rebuilt: f.rebuilt,
        state_bytes: f.state_bytes,
        load_ms: round(f.load_ms),
        decode_ms: round(f.decode_ms),
        step_ms: round(f.step_ms),
        encode_ms: round(f.encode_ms),
      });
    }
  } catch {
    // A log that cannot be written never changes the poll.
  }
}

const round = (n: number) => Math.round(n * 10) / 10;

/** One `tracker_calls` line per tracker method that sent a request in this poll. */
function logTrackerCalls(logger: Logger): void {
  try {
    for (const [method, t] of trackerCallTimes()) {
      logger.log({
        kind: "tracker_calls",
        method,
        calls: t.calls,
        total_ms: Math.round(t.total_ms),
        max_ms: Math.round(t.max_ms),
      });
    }
  } catch {
    // A log that cannot be written never changes the poll.
  }
}

/** One `events_read` line: the event rows this poll's store reads fetched. */
function logEventsRead(logger: Logger): void {
  try {
    const { total, methods } = eventReadCounts();
    logger.log({ kind: "events_read", total, methods, zod_rows: eventRowZod.rows });
  } catch {
    // A log that cannot be written never changes the poll.
  }
}

/** The least total time a store method needs to get a `store_calls` line. */
const STORE_CALLS_MIN_MS = 20;

/** Store methods whose `store_calls` line is written in each poll that called them, however fast. */
const ALWAYS_LOGGED_STORE_CALLS: readonly string[] = [
  "followupsToTell",
  "cardEventsOfKind",
  "ownerNeedEventsOfCard",
];

/** One `store_calls` line per store method that used at least `STORE_CALLS_MIN_MS` in this poll. */
function logStoreCalls(logger: Logger): void {
  try {
    for (const [method, t] of storeCallTimes()) {
      if (t.total_ms < STORE_CALLS_MIN_MS && !ALWAYS_LOGGED_STORE_CALLS.includes(method)) continue;
      logger.log({
        kind: "store_calls",
        method,
        calls: t.calls,
        total_ms: Math.round(t.total_ms),
        max_ms: Math.round(t.max_ms),
      });
    }
  } catch {
    // A log that cannot be written never changes the poll.
  }
}
