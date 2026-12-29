import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  type Config,
  claudeModelOf,
  describeConfigError,
  devdHome,
  type EffortLevel,
  interactiveRunnerOptions,
  type LaunchLimits,
  launchEffortFor,
  launchLimits,
  launchModel,
  loadConfig,
} from "../core/config.ts";
import { CardId, cardRefSafe } from "../core/ids.ts";
import { JsonlFileLogger, type Logger } from "../core/log.ts";
import { runMachineNeeds, shellRunner } from "../core/needs.ts";
import { credentialIsSet } from "../core/owner-need.ts";
import { runCheck } from "../core/owner-need-check.ts";
import { err, ok, type Result } from "../core/result.ts";
import { run } from "../core/run.ts";
import {
  describeStoreError,
  SessionBuckets,
  type SessionRow,
  SessionUsage,
  Store,
  VERIFY_FAIL_CAP,
} from "../core/store.ts";
import { DISK_COMMAND, parseDiskReading } from "../machines/disk.ts";
import { typableText } from "../messages/typable.ts";
import { AdoptRequest, NeedsCheckRequest, StartRequest } from "../remote/start-request.ts";
import {
  BaseCheckRequest,
  CheckRunRequest,
  CodexAttemptRequest,
  CodexBundleRequest,
  CodexCleanupRequest,
  CodexPublishRequest,
  CodexReviewRequest,
  CodexVerificationRequest,
  CodexVerifyRequest,
  CredentialCheckRequest,
  LoginRequest,
  ProbeLiveRequest,
  StartReceiptRequest,
} from "../remote/worker.ts";
import {
  BRIEF_FILE_THRESHOLD,
  briefMessage,
  fullCardText,
  writeBriefFile,
} from "../sessions/brief.ts";
import {
  approveCodexRebase,
  type CodexRebasePlan,
  publishCodexHandoff,
  readPublishedCodexBundle,
} from "../sessions/codex/handoff.ts";
import { codexLoggedIn } from "../sessions/codex/login.ts";
import { checkCodexStagingCleanup, discardCodexStaging } from "../sessions/codex/staging-record.ts";
import { holdTypedPrompt, restoreHold } from "../sessions/first-prompt.ts";
import { markGone } from "../sessions/gone-check.ts";
import {
  describeLifecycleError,
  type LifecycleDeps,
  recreateOthers,
  resumeSession,
  stopSession,
} from "../sessions/lifecycle.ts";
import { toolReport } from "../sessions/machine.ts";
import { configuredProjectFailures } from "../sessions/preflight.ts";
import { currentProbe, probeRefOf, refOf, statusRefOf, usesCodexSession } from "../sessions/ref.ts";
import {
  describeSessionError,
  type LaunchChoice,
  messageReaderOf,
  type SessionRef,
  type SessionRunner,
  type SessionTarget,
  segmentReaderOf,
} from "../sessions/runner.ts";
import {
  type ReadLimit,
  SCAN_LATE_REASON,
  type ScanStep,
  type SessionScan,
  scanEach,
} from "../sessions/scan-deadline.ts";
import { hashSessionSecret, SESSION_SECRET_VARIABLE } from "../sessions/secret.ts";
import { createSlotLedger } from "../sessions/slots.ts";
import {
  describeSpawnError,
  HQ,
  type SpawnDeps,
  sessionsLock,
  spawnLocked,
} from "../sessions/spawn.ts";
import { ledgerCapOf, standaloneLimits } from "../sessions/standalone-slots.ts";
import type { VerifierCheckout } from "../sessions/verifier-checkout.ts";
import { mainCheckout, worktreeBranch } from "../sessions/worktree.ts";
import { checkoutRunner, execOf, outputTail } from "../tick/base-red.ts";
import { recordEngineerRead } from "../tick/card-rev.ts";
import { markerLive, processAlive } from "../verify/marker.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { realProbe } from "./probe.ts";
import { reviewCommand } from "./review.ts";
import { refuseOnPreflight, verifierCallerRefusal } from "./spawn.ts";
import { verifyOnCodexWorker } from "./verify.ts";

const USAGE =
  "usage: devd worker start|start-receipt|adopt|live|status|probe-live|usage|buckets|idle|pane|keys|activity|scan|snapshot|stop|stop-unit|codex-stop|codex-cleanup|codex-publish|codex-bundle|codex-verify|codex-review|codex-verification|sweep|resume|login|needs-check|credential-check|check-run|base-check|verify-reset|verify-live   (one JSON request on stdin)\n";

const VerifyResetRequest = z.strictObject({ card: CardId });

/**
 * Whether a verify of the card runs on this host, read-only: the marker file of the running
 * verify, or an unsettled verify row of this store whose process is alive.
 */
async function verifyLive(req: z.infer<typeof VerifyResetRequest>, o: Opened): Promise<Outcome> {
  const running =
    markerLive(o.lockDir, req.card) ||
    o.store.openVerifies(req.card).some((v) => v.pid !== null && processAlive(v.pid));
  return { reply: { result: "live", running }, code: EXIT_OK };
}

/** One verb's answer: the JSON object it prints and its exit code. */
type Outcome = { readonly reply: object; readonly code: number };

type Reply = {
  readonly result: "started" | "already-running";
  readonly session_id: string;
  readonly name: string;
  readonly handle: string;
  readonly cwd: string;
  readonly branch: string;
  readonly worktrees?: { repo_key: string; path: string; branch: string; clone_root?: string }[];
  readonly retained_clone_root?: string;
  readonly secret_hash: string;
};

function parseRequest<T extends z.ZodType>(
  schema: T,
  raw: string,
): { ok: true; value: z.infer<T> } | { ok: false; reason: string } {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "the request is not JSON" };
  }
  const parsed = schema.safeParse(json);
  return parsed.success
    ? { ok: true, value: parsed.data }
    : { ok: false, reason: z.prettifyError(parsed.error) };
}

/**
 * Wraps a runner to note the ref its `start` returns, so the worker can tell a session it
 * launched from one it found already running.
 */
export function watched(runner: SessionRunner): {
  runner: SessionRunner;
  started: () => SessionRef | null;
} {
  let last: SessionRef | null = null;
  const strictProbe = runner.probeLive?.bind(runner);
  const wrapped: SessionRunner = {
    start: async (spec) => {
      const res = await runner.start(spec);
      if (res.ok) last = res.value;
      return res;
    },
    stop: (s) => runner.stop(s),
    resume: (s, spec) => runner.resume(s, spec),
    status: (s, opts) => runner.status(s, opts),
    ...(strictProbe === undefined
      ? {}
      : {
          probeLive: (s: SessionRef, opts: { timeoutMs: number; signal?: AbortSignal }) =>
            strictProbe(s, opts),
        }),
    usage: (s) => runner.usage(s),
    buckets: (s) => runner.buckets(s),
    idle: (s, opts) => runner.idle(s, opts),
    pane: (s, n, opts) => runner.pane(s, n, opts),
    sendKeys: (s, keys) => runner.sendKeys(s, keys),
    activity: (s, opts) => runner.activity(s, opts),
    machineSessions: () => runner.machineSessions(),
    outsideWork: (ids) => runner.outsideWork(ids),
    detach: (argv) => runner.detach(argv),
    once: (req) => runner.once(req),
  };
  // A reader of segments keeps its settings, so the stored segment holds the launch's model.
  const reader = segmentReaderOf(runner);
  const wrappedWithSegments =
    reader === null
      ? wrapped
      : Object.assign(wrapped, {
          segmentSettings: (t: SessionTarget) => reader.segmentSettings(t),
          messages: (s: SessionRef) => reader.messages(s),
        });
  return { runner: wrappedWithSegments, started: () => last };
}

/**
 * Starts the Engineer for one attempt id, under the sessions lock. A repeated request
 * finds the session its first call made, or the live unit a cut-off first call left
 * without a row, and starts nothing twice.
 */
export async function startWorker(
  req: StartRequest,
  spawnDeps: SpawnDeps,
  watch: () => SessionRef | null,
  env: CliDeps["env"],
  placedBy: "hq" | undefined,
  checkProject?: () => Promise<string | null>,
): Promise<Outcome> {
  const { store, runner } = spawnDeps;
  const reply = (result: "started" | "already-running") => startReply(req, store, result);
  const lock = await sessionsLock(spawnDeps);
  if (!lock.ok) return failed(`another devd spawn is running: ${lock.error}`);
  try {
    const row = store.getSession(req.attempt);
    if (store.eventsWithKey("spawn.attempt-retired", req.attempt).length !== 0)
      return failed("attempt retired");
    if (row !== null) return await existingStart(req, row, runner, store, reply);
    const refusal = await checkProject?.();
    if (refusal != null) return failed(refusal);
    const spawned = await spawnLocked(
      {
        target: { role: "engineer", card: req.card },
        ...(req.extra_tools === undefined ? {} : { extraTools: req.extra_tools }),
        ...(req.model === undefined ? {} : { model: req.model }),
        ...verifierFields(req),
        ...(req.tester ? { tester: true } : {}),
        ...(req.tester !== true ? { verifierStagingProject: req.project } : {}),
        ...(req.launch === undefined ? {} : { launch: req.launch }),
        prompt: req.prompt,
        brief: req.brief,
        cwd: req.repo_path,
        env,
        repo: req.repo_path,
        project: req.project,
        repoKey: req.repo_key,
        ...(req.repos === undefined ? {} : { repos: req.repos }),
        existingWorktree: req.existing_worktree,
        sessionId: req.attempt,
        placedBy,
      },
      spawnDeps,
    );
    if (!spawned.ok) return failed(describeSpawnError(spawned.error));
    const alreadyRunning = watch()?.alreadyRunning === true;
    // Keep the receipt beside the worker's copy, only for a newly delivered brief.
    if (!alreadyRunning) recordEngineerRead(store, req.card, req.card_text);
    return reply(alreadyRunning ? "already-running" : "started");
  } finally {
    lock.value.release();
  }
}

/** The verifier fields of a start request: the flag, and the checkouts the worker makes. */
function verifierFields(req: StartRequest): {
  verifier?: true;
  verifierCheckout?: VerifierCheckout;
} {
  return {
    ...(req.verifier ? { verifier: true } : {}),
    ...(req.verifier_checkout === undefined ? {} : { verifierCheckout: req.verifier_checkout }),
  };
}

function startReply(
  req: StartReceiptRequest,
  store: Store,
  result: "started" | "already-running",
  includePlacement = false,
): Outcome {
  const row = store.getSession(req.attempt);
  if (row === null) return failed("the session row is missing after the start");
  if (row.runtime === "codex" && row.native_session_id === undefined)
    return failed("the Codex session has no recorded native session ID");
  const secretHash = store.sessionSecretHash(row.session_id);
  if (secretHash === null) return failed("the session has no secret hash");
  return {
    reply: {
      result,
      session_id: row.session_id,
      name: row.name,
      handle: row.handle,
      ...(row.native_session_id === undefined ? {} : { native_session_id: row.native_session_id }),
      cwd: row.cwd,
      branch: store.getWorktree(req.card, "hq")?.branch ?? worktreeBranch(req.card),
      ...receiptWorktrees(req, store, includePlacement),
      secret_hash: secretHash,
    } satisfies Reply,
    code: EXIT_OK,
  };
}

function receiptWorktrees(
  req: StartReceiptRequest,
  store: Store,
  includePlacement: boolean,
): Pick<Reply, "worktrees" | "retained_clone_root"> {
  const one = store.getWorktree(req.card, "hq");
  const multi =
    req.repos !== undefined || (includePlacement && store.cardRepos(req.card).length > 1);
  if (!multi)
    return includePlacement && one?.retained && one.clone_root
      ? { retained_clone_root: one.clone_root }
      : {};
  return {
    worktrees: store.worktreesOf(req.card, "hq").flatMap((w) =>
      w.repo_key
        ? [
            {
              repo_key: w.repo_key,
              path: w.path,
              branch: w.branch,
              ...(includePlacement && w.clone_root !== undefined
                ? { clone_root: w.clone_root }
                : {}),
            },
          ]
        : [],
    ),
  };
}

async function existingStart(
  req: StartReceiptRequest,
  row: SessionRow,
  runner: SessionRunner,
  store: Store,
  reply: (result: "already-running") => Outcome,
): Promise<Outcome> {
  const mismatch = startIdentityMismatch(req, row);
  if (mismatch !== null) return failed(mismatch);
  if (runner.probeLive !== undefined) {
    if (row.status !== "running") return failed("attempt ended");
    const live = await runner.probeLive(probeRefOf(row, store), { timeoutMs: 3_000 });
    if (!live.ok) return failed(describeSessionError(live.error));
    return live.value ? reply("already-running") : failed("attempt ended");
  }
  const status = await runner.status(refOf(row));
  if (!status.ok) return failed(describeSessionError(status.error));
  return status.value === "running" ? reply("already-running") : failed("attempt ended");
}

function startIdentityMismatch(req: StartReceiptRequest, row: SessionRow): string | null {
  if (
    (row.runtime === "codex" || req.launch !== undefined) &&
    (row.runtime !== req.launch?.runner ||
      row.launch_provider !== req.launch?.provider ||
      row.launch_model !== req.model ||
      row.card_id !== req.card)
  )
    return "the existing attempt belongs to a different Engineer launch";
  if (row.verifier !== req.verifier || row.tester !== req.tester)
    return "the existing attempt belongs to a different Engineer role";
  return null;
}

function failed(reason: string): Outcome {
  return { reply: { result: "failed", reason }, code: EXIT_FAIL };
}

/** What every verb needs, opened once the request has parsed. */
type Opened = {
  readonly requestAt?: number;
  readonly config: Config;
  readonly verifyFailureLimit: number;
  readonly model: string;
  readonly modelFor: (target: SessionTarget) => string;
  readonly limits: (role: SessionTarget["role"]) => LaunchLimits;
  readonly effort: (role: SessionTarget["role"]) => EffortLevel | undefined;
  readonly store: Store;
  readonly logger: Logger;
  readonly lockDir: string;
  readonly home: string;
  readonly machines: Config["machines"];
};

/** Opens the config, the model setting, the store and the logger; or the usage failure. */
function open(deps: CliDeps): { ok: true; value: Opened } | { ok: false; reason: string } {
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) return { ok: false, reason: describeConfigError(config.error) };
  const model = claudeModelOf(config.value);
  if (model === undefined)
    return { ok: false, reason: `set claude_model in ${join(home, "config.json")}` };
  const store = Store.openIn(home, config.value, deps.clock);
  if (!store.ok) return { ok: false, reason: describeStoreError(store.error) };
  const logger = new JsonlFileLogger(config.value.log_path ?? join(home, "devd.log"), deps.clock);
  return {
    ok: true,
    value: {
      config: config.value,
      verifyFailureLimit: config.value.verify_failure_limit ?? VERIFY_FAIL_CAP,
      model,
      modelFor: launchModel(config.value, store.value, model),
      limits: (role) => launchLimits(config.value, role),
      effort: launchEffortFor(config.value, store.value),
      store: store.value,
      logger,
      lockDir: join(home, "locks"),
      home,
      machines: config.value.machines,
    },
  };
}

type Verb = (deps: CliDeps) => Promise<number>;

/**
 * A verb: it reads and checks one request, opens what it needs, runs, and prints one JSON
 * object. A request or an open that fails is a usage exit; the store closes on every path.
 */
function verb<T extends z.ZodType>(
  schema: T,
  run: (req: z.infer<T>, opened: Opened, deps: CliDeps) => Promise<Outcome>,
): Verb {
  return async (deps) => {
    const requestAt = deps.clock.now();
    const print = (reply: object) => deps.out(`${JSON.stringify(reply)}\n`);
    const parsed = parseRequest(schema, await deps.readStdin());
    if (!parsed.ok) {
      print({ result: "failed", reason: parsed.reason });
      return EXIT_USAGE;
    }
    const opened = open(deps);
    if (!opened.ok) {
      print({ result: "failed", reason: opened.reason });
      return EXIT_USAGE;
    }
    try {
      const res = await run(parsed.value, { ...opened.value, requestAt }, deps);
      print(res.reply);
      return res.code;
    } finally {
      opened.value.store.close();
    }
  };
}

const ledgerOf = (o: Opened, deps: CliDeps) =>
  deps.slotPorts === undefined
    ? undefined
    : createSlotLedger({
        env: deps.env,
        ports: deps.slotPorts(o.logger),
        defaultCap: ledgerCapOf(standaloneLimits(o.config, o.store)),
        hqSlots: o.config.engineer_slots,
      });

const runnerOf = (o: Opened, deps: CliDeps): SessionRunner =>
  deps.runner({
    ...interactiveRunnerOptions(o.config),
    probeCurrent: (ref) => currentProbe(o.store, ref),
    clock: deps.clock,
    logger: o.logger,
    lockDir: o.lockDir,
    model: o.model,
    modelFor: o.modelFor,
    limits: o.limits,
    effort: o.effort,
    env: deps.env,
    traceDir: join(o.home, "once-trace"),
  });

const lifecycleDeps = (o: Opened, deps: CliDeps): LifecycleDeps => ({
  store: o.store,
  config: o.config,
  slots: ledgerOf(o, deps),
  runner: runnerOf(o, deps),
  clock: deps.clock,
  lockDir: o.lockDir,
  rolesDir: join(o.home, "roles"),
});

/**
 * The lifecycle deps of a worker resume. With `git`, the resume makes a missing worktree again
 * with the code HQ uses; `reopened` is HQ's answer, as the worker has no tracker or landings.
 */
function resumeDeps(req: z.infer<typeof ResumeRequest>, o: Opened, deps: CliDeps): LifecycleDeps {
  return {
    ...lifecycleDeps(o, deps),
    // The fetch of a remade worktree needs the git login of the machine, which lives under HOME.
    git: deps.git({ clock: deps.clock, logger: o.logger, env: definedEnv(deps.env) }),
    reopened: async () => req.reopened === true,
    workerResume: true,
  };
}

/** Only the variables that are set: a child process gets exactly these. */
function definedEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v;
  return out;
}

/** Whether the requested worker login works, without a model call. */
async function login(
  req: z.infer<typeof LoginRequest>,
  o: Opened,
  deps: CliDeps,
): Promise<Outcome> {
  if (req.runner === "codex") {
    const home = o.config.engineer_runners?.codex?.home;
    const logged_in =
      home !== undefined &&
      (await codexLoggedIn(home, deps.env, { clock: deps.clock, logger: o.logger }, deps.exec));
    return { reply: { logged_in }, code: EXIT_OK };
  }
  const { loggedIn } = await toolReport({
    clock: deps.clock,
    logger: o.logger,
    env: deps.env,
    which: deps.which,
    probe: deps.probe ?? realProbe,
    version: deps.version,
  });
  return { reply: { logged_in: loggedIn }, code: EXIT_OK };
}

/** Runs the machine-need checks, and the install of a need that needs no sudo; starts nothing. */
async function needsCheck(
  req: z.infer<typeof NeedsCheckRequest>,
  o: Opened,
  deps: CliDeps,
): Promise<Outcome> {
  const checks = await runMachineNeeds(
    req.machine_needs,
    shellRunner(o.home, { clock: deps.clock, logger: o.logger, exec: deps.exec }),
  );
  return { reply: { result: "ok", machine_checks: checks }, code: EXIT_OK };
}

/** Whether a variable is set in this machine's credentials file; the value is never sent. */
async function credentialCheck(
  req: z.infer<typeof CredentialCheckRequest>,
  _o: Opened,
  deps: CliDeps,
): Promise<Outcome> {
  return {
    reply: { result: "ok", set: credentialIsSet(req.name, deps.env) },
    code: EXIT_OK,
  };
}

/** Runs the check command of an owner need on this machine and reports how it ended. */
async function checkRun(
  req: z.infer<typeof CheckRunRequest>,
  _o: Opened,
  deps: CliDeps,
): Promise<Outcome> {
  const out = await runCheck(req.command, deps.clock, deps.exec);
  return {
    reply: { result: "ok", exit: out.exit, timed_out: out.timedOut },
    code: EXIT_OK,
  };
}

/**
 * Runs the second check of a red main here: the repo's test command on a detached checkout of
 * the commit in the clone `root`, the same runner HQ uses. The reply is the run and the last
 * lines of the output of a run that had failures.
 */
async function baseCheck(
  req: z.infer<typeof BaseCheckRequest>,
  o: Opened,
  deps: CliDeps,
): Promise<Outcome> {
  const exec = execOf(deps.env, deps.clock, o.logger, deps.exec);
  // The clone may be older than HQ's newest main commit: fetch it, only when it is missing.
  const held = await exec("git", ["cat-file", "-e", `${req.commit}^{commit}`], {
    cwd: req.root,
    timeoutMs: 60_000,
    purpose: "base check: is the commit in this clone",
  });
  if (held !== null && held.exitCode !== 0)
    await exec("git", ["fetch", "--quiet", "origin"], {
      cwd: req.root,
      timeoutMs: 120_000,
      purpose: "base check: fetch the commit into this clone",
    });
  const run = await checkoutRunner({
    root: req.root,
    testCmd: req.test_cmd,
    exec,
    timeoutMs: req.timeout_ms,
    scratchEnv: deps.env,
  })(req.commit, req.ids);
  const reply = run.kind === "done" ? { kind: run.kind, failed: [...run.failed] } : run;
  const tail = run.kind === "done" && run.output !== undefined ? outputTail(run.output) : "";
  return { reply: { result: "ok", host: hostname(), run: reply, tail }, code: EXIT_OK };
}

const unknown = (id: string): Outcome => ({
  reply: { result: "unknown", session_id: id },
  code: EXIT_OK,
});

const LiveRequest = z.strictObject({});
const SessionRequest = z.strictObject({ session_id: z.uuid() });
const MessagesRequest = z.strictObject({
  session_id: z.uuid(),
  since: z.number().int().nonnegative().optional(),
});
const PaneRequest = z.strictObject({
  session_id: z.uuid(),
  lines: z.number().int().min(1).max(200),
  styled: z.boolean().optional(),
});

/** The snapshot's pane line count. */
const SnapshotRequest = z.strictObject({
  lines: z.number().int().min(1).max(200),
  /** Per session id, where its turns are read from. */
  since: z.record(z.uuid(), z.number().int().nonnegative()).optional(),
});

/** A scan's reads of several sessions, with the pane's line count. */
const ScanRequest = z.strictObject({
  // No upper bound: HQ sends every live session of the machine, and a cap would make a busy
  // machine unreadable as a whole.
  session_ids: z.array(z.uuid()).min(1),
  lines: PaneRequest.shape.lines,
});

const KeysRequest = z.union([
  z.strictObject({ session_id: z.uuid(), text: z.string() }),
  z.strictObject({ session_id: z.uuid(), enter: z.literal(true) }),
  z.strictObject({ session_id: z.uuid(), escape: z.literal(true) }),
  z.strictObject({ session_id: z.uuid(), down: z.literal(true) }),
  z.strictObject({ session_id: z.uuid(), up: z.literal(true) }),
]);

const ResumeRequest = z.strictObject({
  session_id: z.uuid(),
  message: z.string().min(1),
  card_text: StartRequest.shape.card_text.optional(),
  /** Tools and a model a resume on HQ chose, merged with the stored ones. */
  extra_tools: StartRequest.shape.extra_tools,
  model: StartRequest.shape.model,
  /** The id of a new conversation HQ chose, after a context-limit stop. */
  conversation_id: z.uuid().optional(),
  /** With `conversation_id`: the stored conversation file is gone, which the first message says. */
  conversation_gone: z.literal(true).optional(),
  /** HQ's answer for the card: reopened after landing, so a missing branch is made at the tip. */
  reopened: z.boolean().optional(),
  // Legacy request field. The persisted session project selects the worker settings.
  verifier_staging_project: z.string().min(1).optional(),
});

/** Whether a session's unit runs. Read-only: an ended unit is answered, not recorded. */
async function status(
  req: z.infer<typeof SessionRequest>,
  o: Opened,
  deps: CliDeps,
  limit?: ReadLimit,
): Promise<Outcome> {
  const row = o.store.getSession(req.session_id);
  if (row === null) return unknown(req.session_id);
  const answer = (result: "running" | "stopped" | "no-pane"): Outcome => ({
    reply: { result, session_id: row.session_id, name: row.name, handle: row.handle, cwd: row.cwd },
    code: EXIT_OK,
  });
  // A row that ended as done can leave its unit running, so only that unit is read.
  if (row.status === "gone" && row.exit_reason !== "done") return answer("stopped");
  const res = await runnerOf(o, deps).status(statusRefOf(row), limit);
  return res.ok ? answer(res.value) : failed(describeSessionError(res.error));
}

function matchesNativeSession(req: ProbeLiveRequest, row: SessionRow): boolean {
  return req.runtime === "codex"
    ? req.native_session_id !== undefined && req.native_session_id === row.native_session_id
    : req.native_session_id === undefined;
}

/** A strict read never substitutes ordinary status or a different attempt. */
async function probeLive(req: ProbeLiveRequest, o: Opened, deps: CliDeps): Promise<Outcome> {
  const matches = (row: SessionRow | null): row is SessionRow =>
    row !== null &&
    row.name === req.name &&
    row.machine === HQ &&
    row.runtime === req.runtime &&
    matchesNativeSession(req, row) &&
    row.handle === req.handle &&
    o.store.sessionSecretHash(row.session_id) === req.attempt_hash &&
    (row.status === "running" || row.status === "waiting-in-hook");
  const row = o.store.getSession(req.session_id);
  if (!matches(row)) return failed("strict probe identity or attempt does not match");
  const localAttemptAt = row.resumed_at ?? row.started_at;
  const runner = runnerOf(o, deps);
  if (!runner.probeLive) return failed("the runner has no strict liveness probe");
  const deadline = (o.requestAt ?? deps.clock.now()) + req.timeout_ms;
  const left = deadline - deps.clock.now();
  if (left <= 0) return failed("strict probe timed out");
  const controller = new AbortController();
  const cancel = deps.clock.timer(left, () => controller.abort());
  try {
    const res = await runner.probeLive(probeRefOf(row, o.store), {
      timeoutMs: left,
      signal: controller.signal,
    });
    const fresh = o.store.getSession(req.session_id);
    if (
      controller.signal.aborted ||
      deps.clock.now() >= deadline ||
      !matches(fresh) ||
      (fresh.resumed_at ?? fresh.started_at) !== localAttemptAt
    )
      return failed("strict probe expired or attempt changed");
    if (!res.ok) return failed(describeSessionError(res.error));
    if (typeof res.value !== "boolean") return failed("invalid strict probe result");
    return {
      reply: {
        result: "ok",
        session_id: row.session_id,
        attempt_hash: req.attempt_hash,
        live: res.value,
      },
      code: EXIT_OK,
    };
  } catch (e) {
    return failed(e instanceof Error ? e.message : String(e));
  } finally {
    cancel();
  }
}

/** The session's token usage from its transcript; null before it has one. Read-only. */
async function usage(
  req: z.infer<typeof SessionRequest>,
  o: Opened,
  deps: CliDeps,
): Promise<Outcome> {
  const row = o.store.getSession(req.session_id);
  if (row === null) return unknown(req.session_id);
  const res = await runnerOf(o, deps).usage(refOf(row));
  if (!res.ok) return failed(describeSessionError(res.error));
  const checked = SessionUsage.nullable().safeParse(res.value);
  if (!checked.success)
    return failed(`the usage read is not valid: ${z.prettifyError(checked.error)}`);
  return {
    reply: { result: "ok", session_id: row.session_id, usage: checked.data },
    code: EXIT_OK,
  };
}

/**
 * The session's counted turns at or after `since`, each with its model, tool and CLI version,
 * from its transcript; null before it has one. Read-only. A turn is sent again by the next call
 * only when its time is the `since` the caller gives, and HQ counts a turn id once.
 */
async function messages(
  req: z.infer<typeof MessagesRequest>,
  o: Opened,
  deps: CliDeps,
): Promise<Outcome> {
  const row = o.store.getSession(req.session_id);
  if (row === null) return unknown(req.session_id);
  const reader = messageReaderOf(runnerOf(o, deps));
  if (reader === null) return failed("this runner reads no turns");
  const res = await reader.messages(refOf(row));
  if (!res.ok) return failed(describeSessionError(res.error));
  const since = req.since ?? 0;
  const turns = res.value === null ? null : res.value.filter((m) => m.at >= since);
  return {
    reply: { result: "ok", session_id: row.session_id, messages: turns },
    code: EXIT_OK,
  };
}

/** The session's token buckets from its transcript; null before it has one. Read-only. */
async function buckets(
  req: z.infer<typeof SessionRequest>,
  o: Opened,
  deps: CliDeps,
): Promise<Outcome> {
  const row = o.store.getSession(req.session_id);
  if (row === null) return unknown(req.session_id);
  const res = await runnerOf(o, deps).buckets(refOf(row));
  if (!res.ok) return failed(describeSessionError(res.error));
  const checked = SessionBuckets.nullable().safeParse(res.value);
  if (!checked.success)
    return failed(`the buckets read is not valid: ${z.prettifyError(checked.error)}`);
  return {
    reply: { result: "ok", session_id: row.session_id, buckets: checked.data },
    code: EXIT_OK,
  };
}

/** Whole seconds since the transcript was last written; null when there is none. Read-only. */
async function idle(
  req: z.infer<typeof SessionRequest>,
  o: Opened,
  deps: CliDeps,
  limit?: ReadLimit,
): Promise<Outcome> {
  const row = o.store.getSession(req.session_id);
  if (row === null) return unknown(req.session_id);
  const res = await runnerOf(o, deps).idle(refOf(row), limit);
  if (!res.ok) return failed(describeSessionError(res.error));
  const checked = z.number().int().nonnegative().nullable().safeParse(res.value);
  if (!checked.success)
    return failed(`the idle read is not valid: ${z.prettifyError(checked.error)}`);
  return {
    reply: { result: "ok", session_id: row.session_id, idle_s: checked.data },
    code: EXIT_OK,
  };
}

/** The last lines of the session's terminal. Read-only; the text is returned, not logged. */
async function pane(
  req: z.infer<typeof PaneRequest>,
  o: Opened,
  deps: CliDeps,
  limit?: ReadLimit,
): Promise<Outcome> {
  const row = o.store.getSession(req.session_id);
  if (row === null) return unknown(req.session_id);
  const res = await runnerOf(o, deps).pane(
    refOf(row),
    req.lines,
    req.styled === true ? { styled: true, ...limit } : limit,
  );
  if (res.ok) return { reply: { result: "ok", text: res.value }, code: EXIT_OK };
  if (res.error.kind === "pane-failed" && res.error.gone === true)
    return { reply: { result: "no-pane", session_id: row.session_id }, code: EXIT_OK };
  return failed(describeSessionError(res.error));
}

/** The keys a `keys` request names. */
function keyOf(req: z.infer<typeof KeysRequest>): Parameters<SessionRunner["sendKeys"]>[1] {
  if ("text" in req) return { text: req.text };
  if ("enter" in req) return "Enter";
  if ("down" in req) return "Down";
  return "up" in req ? "Up" : "Escape";
}

/** Types into the session's terminal. Text that is not typable is refused before any lookup. */
async function keys(req: z.infer<typeof KeysRequest>, o: Opened, deps: CliDeps): Promise<Outcome> {
  if ("text" in req && !typableText(req.text)) return failed("text not typable");
  const row = o.store.getSession(req.session_id);
  if (row === null) return unknown(req.session_id);
  // The hook of this session reads this store: it skips a line devd types, not a prompt of a person.
  const earlier = "text" in req ? holdTypedPrompt(o.store, row.name, req.text) : null;
  const res = await runnerOf(o, deps).sendKeys(refOf(row), keyOf(req));
  if (!res.ok) {
    if ("text" in req)
      await restoreHold(o.store, runnerOf(o, deps), refOf(row), row.name, earlier, req.text);
    return failed(describeSessionError(res.error));
  }
  return { reply: { result: "ok" }, code: EXIT_OK };
}

/** Whole seconds since the pane last showed output, and whether a tool runs. Read-only. */
async function activity(
  req: z.infer<typeof SessionRequest>,
  o: Opened,
  deps: CliDeps,
  limit?: ReadLimit,
): Promise<Outcome> {
  const row = o.store.getSession(req.session_id);
  if (row === null) return unknown(req.session_id);
  const res = await runnerOf(o, deps).activity(refOf(row), limit);
  if (!res.ok) return failed(describeSessionError(res.error));
  const checked = z
    .strictObject({
      quiet_s: z.number().int().nonnegative(),
      tool_running: z.boolean().nullable(),
    })
    .safeParse(res.value);
  if (!checked.success)
    return failed(`the activity read is not valid: ${z.prettifyError(checked.error)}`);
  return { reply: { result: "ok", session_id: row.session_id, ...checked.data }, code: EXIT_OK };
}

/** The `result` of a verb's reply; "" when it has none. */
const resultOf = (reply: object): string =>
  "result" in reply && typeof reply.result === "string" ? reply.result : "";

/**
 * One session's part of a scan: the replies the status, activity, idle and pane verbs give,
 * in that order, up to the first that is not a plain answer. So a status other than `running`,
 * an unknown id or a failed read ends this session's reads, as one verb call after another would.
 */
function scanOne(id: string, lines: number, o: Opened, deps: CliDeps): SessionScan<object> {
  const req = { session_id: id };
  const part: Record<string, object> = {};
  const step = (
    name: string,
    want: string,
    verb: (limit: ReadLimit) => Promise<Outcome>,
  ): ScanStep => ({
    read: async (limit) => {
      const { reply } = await verb(limit);
      part[name] = reply;
      return resultOf(reply) === want;
    },
    // A read the deadline cut is a failed read of its own verb; the reads before it stand.
    late: () => {
      part[name] = { result: "failed", reason: SCAN_LATE_REASON };
    },
  });
  return {
    steps: [
      step("status", "running", (limit) => status(req, o, deps, limit)),
      step("activity", "ok", (limit) => activity(req, o, deps, limit)),
      step("idle", "ok", (limit) => idle(req, o, deps, limit)),
      step("pane", "ok", (limit) => pane({ ...req, lines }, o, deps, limit)),
    ],
    result: () => ({ session_id: id, ...part }),
  };
}

/**
 * The scan's reads of several sessions in one call, so HQ makes one call to this machine per
 * scan and not four per session. The sessions are read side by side; each session's reads are
 * its own, in order: a failed or late one stops only that session's. Read-only.
 */
async function scan(req: z.infer<typeof ScanRequest>, o: Opened, deps: CliDeps): Promise<Outcome> {
  const sessions = await scanEach(deps.clock, req.session_ids, (id) =>
    scanOne(id, req.lines, o, deps),
  );
  return { reply: { result: "ok", sessions }, code: EXIT_OK };
}

/** The longest the disk read or one worktree read of a snapshot may take. */
const SNAPSHOT_READ_MS = 5_000;

/**
 * One session row of a snapshot: the reads of a scan, then its usage and its worktree head
 * and branch. A read that fails leaves its part out, and HQ reads that fact by its own call.
 */
function snapshotOne(
  id: string,
  req: z.infer<typeof SnapshotRequest>,
  o: Opened,
  deps: CliDeps,
): SessionScan<object> {
  const { lines } = req;
  const since = req.since?.[id];
  const scanned = scanOne(id, lines, o, deps);
  const row = o.store.getSession(id);
  const part: Record<string, unknown> = {};
  const git = deps.git({ clock: deps.clock, logger: o.logger, env: {} });
  const head = (name: "head" | "branch", args: readonly string[]): ScanStep => ({
    read: async (limit) => {
      if (row === null) return true;
      const res = await git({
        cwd: row.cwd,
        args,
        timeoutMs: Math.min(limit.timeoutMs, SNAPSHOT_READ_MS),
      });
      part[name] = res.ok && res.value.exitCode === 0 ? res.value.stdout.trim() : null;
      return true;
    },
    late: () => {
      part[name] = null;
    },
  });
  return {
    steps: [
      ...scanned.steps,
      {
        read: async () => {
          const { reply } = await usage({ session_id: id }, o, deps);
          if (resultOf(reply) === "ok") part.usage = reply;
          return true;
        },
        late: () => {},
      },
      {
        read: async () => {
          const { reply } = await buckets({ session_id: id }, o, deps);
          if (resultOf(reply) === "ok") part.buckets = reply;
          return true;
        },
        late: () => {},
      },
      {
        read: async () => {
          const { reply } = await messages(
            since === undefined ? { session_id: id } : { session_id: id, since },
            o,
            deps,
          );
          if (resultOf(reply) === "ok") {
            part.messages = reply;
            part.messages_since = since ?? null;
          }
          return true;
        },
        late: () => {},
      },
      head("head", ["rev-parse", "HEAD"]),
      head("branch", ["rev-parse", "--abbrev-ref", "HEAD"]),
    ],
    result: () => ({ ...scanned.result(), ...part, name: row?.name ?? "" }),
  };
}

/**
 * Every pure read a pass takes of this machine, in one answer: the rows not recorded gone with
 * their unit status and reads, the foreign processes, the load, the disk use and the cards with
 * a live verify. It records nothing: it takes no sessions lock, does not record an ended unit
 * as exited and stops no unit, so the `live` verb keeps that work at its own call sites.
 */
async function snapshot(
  req: z.infer<typeof SnapshotRequest>,
  o: Opened,
  deps: CliDeps,
): Promise<Outcome> {
  const rows = o.store.listSessions().filter((row) => row.status !== "gone" && row.machine === HQ);
  const ids = rows.map((r) => r.session_id);
  const [sessions, outside, disk] = await Promise.all([
    scanEach(deps.clock, ids, (id) => snapshotOne(id, req, o, deps)),
    runnerOf(o, deps).outsideWork(ids),
    run(
      {
        cmd: DISK_COMMAND[0] ?? "df",
        args: DISK_COMMAND.slice(1),
        purpose: "snapshot: disk use",
        timeoutMs: SNAPSHOT_READ_MS,
      },
      { clock: deps.clock, logger: o.logger },
    ),
  ]);
  if (!outside.ok) return failed(describeSessionError(outside.error));
  const reading = disk.ok && disk.value.exitCode === 0 ? parseDiskReading(disk.value.stdout) : null;
  const cards = [...new Set(rows.flatMap((r) => (r.card_id === null ? [] : [r.card_id])))];
  const live = cards.filter(
    (card) =>
      markerLive(o.lockDir, CardId.parse(card)) ||
      o.store.openVerifies(CardId.parse(card)).some((v) => v.pid !== null && processAlive(v.pid)),
  );
  return {
    reply: {
      result: "ok",
      lines: req.lines,
      sessions,
      ...outside.value,
      disk:
        reading === null
          ? null
          : { percent: reading.percent, available_bytes: reading.availableBytes },
      verify_checked: cards,
      verify_live: live,
    },
    code: EXIT_OK,
  };
}

/**
 * The sessions that run on this machine: each row that still has a unit, and each session the
 * machine itself shows, on any tmux socket or in any process, whether or not it has a row. A
 * row whose unit has ended is recorded as exited. It also lists the `claude` and `codex`
 * processes that belong to none of these sessions, and the machine's load. One status or scan
 * that cannot be read fails the call, so the list is never shorter than the truth.
 */
async function live(_req: z.infer<typeof LiveRequest>, o: Opened, deps: CliDeps): Promise<Outcome> {
  const lock = await sessionsLock({ lockDir: o.lockDir, clock: deps.clock });
  if (!lock.ok) return failed(`another devd spawn is running: ${lock.error}`);
  try {
    const sessions = await rowSessions(o, deps);
    if (!sessions.ok) return failed(sessions.error);
    const found = await runnerOf(o, deps).machineSessions();
    if (!found.ok) return failed(describeSessionError(found.error));
    for (const s of found.value) {
      if (sessions.value.has(s.sessionId)) continue;
      const name = o.store.getSession(s.sessionId)?.name ?? s.name ?? `devd-${s.sessionId}`;
      sessions.value.set(s.sessionId, { session_id: s.sessionId, name });
    }
    const listed = [...sessions.value.values()];
    const outside = await runnerOf(o, deps).outsideWork(listed.map((s) => s.session_id));
    if (!outside.ok) return failed(describeSessionError(outside.error));
    const box = await ledgerOf(o, deps)?.occupancy?.();
    return {
      reply: {
        result: "ok",
        sessions: listed,
        ...outside.value,
        ...(box?.ok ? { box: box.value } : {}),
      },
      code: EXIT_OK,
    };
  } finally {
    lock.value.release();
  }
}

type Listed = Map<string, { session_id: string; name: string }>;

/** The rows of this machine whose unit still runs; a row whose unit has ended is recorded as exited. */
async function rowSessions(o: Opened, deps: CliDeps): Promise<Result<Listed, string>> {
  const rows = o.store.listSessions().filter((row) => row.status !== "gone" && row.machine === HQ);
  const { recorded } = await markGone(
    rows,
    {
      runner: runnerOf(o, deps),
      clock: deps.clock,
      logger: o.logger,
      store: o.store,
      lockDir: o.lockDir,
    },
    "worker.ts:gone-check",
    deps.goneBudgetMs,
  );
  const gone = new Set(recorded);
  const sessions: Listed = new Map();
  // A row not recorded gone is still listed, so the list is never shorter than the truth.
  for (const row of rows)
    if (!gone.has(row.session_id))
      sessions.set(row.session_id, { session_id: row.session_id, name: row.name });
  return ok(sessions);
}

/**
 * Stops the unit of a gone row that still runs: its reply when one was left, else null.
 * The sessions lock is held through the read and the stop, so a second call, such as the
 * retry of a caller whose wait ended, reads the unit only after this stop has settled.
 */
async function stopLeftUnit(row: SessionRow, o: Opened, deps: CliDeps): Promise<Outcome | null> {
  if (row.exit_reason !== "done") return null;
  const lock = await sessionsLock({ lockDir: o.lockDir, clock: deps.clock });
  if (!lock.ok) return failed(`another devd spawn is running: ${lock.error}`);
  try {
    const runner = runnerOf(o, deps);
    const status = await runner.status(refOf(row));
    if (!status.ok) return failed(describeSessionError(status.error));
    if (status.value !== "running") return null;
    const stopped = await runner.stop(refOf(row));
    if (!stopped.ok) return failed(describeSessionError(stopped.error));
    return {
      reply: { result: "stopped", session_id: row.session_id, name: row.name },
      code: EXIT_OK,
    };
  } finally {
    lock.value.release();
  }
}

async function stop(
  req: z.infer<typeof SessionRequest>,
  o: Opened,
  deps: CliDeps,
): Promise<Outcome> {
  const row = o.store.getSession(req.session_id);
  if (row === null) return unknown(req.session_id);
  if (row.status === "gone") {
    // A row that ended as done can leave its unit running; the stop reaches the unit.
    const left = await stopLeftUnit(row, o, deps);
    if (left !== null) return left;
    return {
      reply: { result: "already-gone", session_id: row.session_id, name: row.name },
      code: EXIT_OK,
    };
  }
  const res = await stopSession(row.session_id, lifecycleDeps(o, deps));
  if (!res.ok) return failed(describeLifecycleError(res.error));
  return {
    reply: {
      result: res.value.alreadyGone ? "already-gone" : "stopped",
      session_id: row.session_id,
      name: row.name,
      warnings: res.value.warnings,
      ...(res.value.path === undefined ? {} : { path: res.value.path }),
    },
    code: EXIT_OK,
  };
}

function workerCodexAttempt(
  store: Store,
  req: CodexAttemptRequest,
  allowGone = false,
): SessionRow | null {
  const row = store.getSession(req.session_id);
  return row !== null &&
    row.role === "engineer" &&
    row.card_id !== null &&
    row.machine === HQ &&
    row.runtime === "codex" &&
    row.verifier !== true &&
    row.tester !== true &&
    (row.status === "running" || (allowGone && row.status === "gone")) &&
    store.sessionSecretHash(row.session_id) === req.attempt_hash
    ? row
    : null;
}

async function cleanCodexAttempt(
  req: z.infer<typeof CodexCleanupRequest>,
  o: Opened,
  deps: CliDeps,
): Promise<Outcome> {
  const lock = await sessionsLock({ lockDir: o.lockDir, clock: deps.clock });
  if (!lock.ok) return failed(lock.error);
  try {
    const row = workerCodexAttempt(o.store, req, true);
    if (row === null) return failed("Codex cleanup does not match the worker assignment");
    const shown = await runnerOf(o, deps).machineSessions();
    if (!shown.ok) return failed(describeSessionError(shown.error));
    if (shown.value.some((session) => session.sessionId === row.session_id))
      return failed("the assigned unit is still running");
    const cleaned = req.check
      ? await checkCodexStagingCleanup(
          o.lockDir,
          row.session_id,
          row.cwd,
          { clock: deps.clock, logger: o.logger },
          deps.env,
        )
      : await discardCodexStaging(o.lockDir, row.session_id, row.cwd);
    return cleaned.ok ? { reply: { result: "cleaned" }, code: EXIT_OK } : failed(cleaned.error);
  } finally {
    lock.value.release();
  }
}

async function codexPublish(req: CodexPublishRequest, o: Opened, deps: CliDeps): Promise<Outcome> {
  const lock = await sessionsLock({ lockDir: o.lockDir, clock: deps.clock });
  if (!lock.ok) return failed(`cannot lock Codex publication: ${lock.error}`);
  try {
    const row = workerCodexAttempt(o.store, req);
    if (row === null) return failed("Codex publication does not match an active worker attempt");

    const published = await publishCodexHandoff(
      o.lockDir,
      row.session_id,
      row.cwd,
      req.commit,
      { clock: deps.clock, logger: o.logger },
      deps.env,
      req.attempt_hash,
    );
    return published.ok
      ? {
          reply: { result: "published", commit: published.value },
          code: EXIT_OK,
        }
      : failed(published.error);
  } finally {
    lock.value.release();
  }
}

async function codexBundle(req: CodexBundleRequest, o: Opened, deps: CliDeps): Promise<Outcome> {
  const lock = await sessionsLock({ lockDir: o.lockDir, clock: deps.clock });
  if (!lock.ok) return failed(`cannot lock Codex bundle lookup: ${lock.error}`);
  try {
    const row = workerCodexAttempt(o.store, req);
    if (row === null) return failed("Codex bundle lookup does not match an active worker attempt");
    const bundle = await readPublishedCodexBundle(
      o.lockDir,
      row.session_id,
      row.cwd,
      req.commit,
      req.default_branch,
      { clock: deps.clock, logger: o.logger },
      deps.env,
    );
    if (!bundle.ok) return failed(bundle.error);
    return {
      code: EXIT_OK,
      reply: {
        result: "bundle",
        branch: bundle.value.branch,
        base: bundle.value.base,
        bundle: bundle.value.bytes.toString("base64"),
      },
    };
  } finally {
    lock.value.release();
  }
}

async function codexVerification(
  req: CodexVerificationRequest,
  o: Opened,
  deps: CliDeps,
): Promise<Outcome> {
  const lock = await sessionsLock({ lockDir: o.lockDir, clock: deps.clock });
  if (!lock.ok) return failed(`cannot lock Codex verification lookup: ${lock.error}`);
  try {
    const row = workerCodexAttempt(o.store, req);
    const card = CardId.safeParse(row?.card_id);
    if (row === null || !card.success)
      return failed("Codex verification lookup does not match an active worker attempt");
    const git = deps.git({
      clock: deps.clock,
      logger: o.logger,
      env: { GIT_NO_REPLACE_OBJECTS: "1" },
    });
    const head = await git({
      cwd: row.cwd,
      args: ["rev-parse", "HEAD", "HEAD^{tree}"],
      timeoutMs: 5_000,
    });
    if (
      !head.ok ||
      head.value.exitCode !== 0 ||
      head.value.stdout.trim() !== `${req.commit}\n${req.tree}`
    )
      return failed("the worker checkout changed since the shipping revision was selected");
    const result = o.store.getVerification(card.data, req.base, req.tree, req.stage);
    return { code: EXIT_OK, reply: { result: "verification", row: result } };
  } finally {
    lock.value.release();
  }
}

async function codexGate(
  req: CodexVerifyRequest | CodexReviewRequest,
  o: Opened,
  deps: CliDeps,
): Promise<Outcome> {
  if (hashSessionSecret(req.secret) !== req.attempt_hash)
    return failed("invalid Codex gate credential");
  const published = await codexPublish(req, o, deps);
  if (published.code !== EXIT_OK) return published;
  const row = workerCodexAttempt(o.store, req);
  const card = CardId.safeParse(row?.card_id);
  if (row === null || !card.success) return failed("Codex gate attempt changed");
  let stdout = "";
  let stderr = "";
  const gateDeps: CliDeps = {
    ...deps,
    cwd: row.cwd,
    env: {
      ...deps.env,
      DEVD_SESSION_ID: row.session_id,
      DEVD_CARD: card.data,
      DEVD_ROLE: "engineer",
      [SESSION_SECRET_VARIABLE]: req.secret,
    },
    out: (text) => {
      stdout += text;
    },
    err: (text) => {
      stderr += text;
    },
    notice: (text) => {
      stderr += text;
    },
  };
  if ("verify" in req) {
    const recovery: { plan?: CodexRebasePlan } = {};
    const code = await verifyOnCodexWorker(
      gateDeps,
      o,
      card.data,
      req.verify,
      req.commit,
      async (plan) => {
        const lock = await sessionsLock({ lockDir: o.lockDir, clock: deps.clock });
        if (!lock.ok) {
          gateDeps.err(`cannot lock Codex rebase: ${lock.error}\n`);
          return EXIT_FAIL;
        }
        try {
          if (plan.head !== req.commit || workerCodexAttempt(o.store, req) === null) {
            gateDeps.err("Codex verification attempt changed before rebase\n");
            return EXIT_FAIL;
          }
          const approved = await approveCodexRebase(
            o.lockDir,
            row.session_id,
            row.cwd,
            req.attempt_hash,
            plan,
          );
          if (!approved.ok) {
            gateDeps.err(`${approved.error}\n`);
            return EXIT_FAIL;
          }
          recovery.plan = plan;
          return EXIT_OK;
        } finally {
          lock.value.release();
        }
      },
    );
    if (recovery.plan !== undefined)
      return { code: EXIT_OK, reply: { result: "rebase-needed", plan: recovery.plan } };
    return {
      code: EXIT_OK,
      reply: { result: "verified", code, stdout, stderr },
    };
  }
  const review = req.review;
  const args =
    review.kind === "code"
      ? ["--card", card.data, ...(review.json ? ["--json"] : [])]
      : [
          "reply",
          "--card",
          card.data,
          "--finding",
          review.finding,
          `--${review.choice}`,
          review.value,
        ];
  const code = await reviewCommand(args, gateDeps);
  return { code: EXIT_OK, reply: { result: "reviewed", code, stdout, stderr } };
}

/**
 * Ends the unit of a session by its id, whether or not a row describes it. It stops nothing
 * for an id the machine does not show, and says `stopped` only when a second list no longer
 * shows the id. The sessions lock is held through both lists, so no spawn can run between.
 */
async function stopUnit(
  req: z.infer<typeof SessionRequest> & { attempt_hash?: string },
  o: Opened,
  deps: CliDeps,
): Promise<Outcome> {
  const lock = await sessionsLock({ lockDir: o.lockDir, clock: deps.clock });
  if (!lock.ok) return failed(`another devd spawn is running: ${lock.error}`);
  try {
    const exact =
      req.attempt_hash === undefined
        ? null
        : workerCodexAttempt(
            o.store,
            {
              session_id: req.session_id,
              attempt_hash: req.attempt_hash,
            },
            true,
          );
    if (req.attempt_hash !== undefined && exact === null)
      return failed("Codex stop does not match an active worker attempt");
    const runner = runnerOf(o, deps);
    const shown = async (): Promise<Result<boolean, string>> => {
      const found = await runner.machineSessions();
      if (!found.ok) return err(describeSessionError(found.error));
      return ok(found.value.some((s) => s.sessionId === req.session_id));
    };
    const before = await shown();
    if (!before.ok) return failed(before.error);
    const reply = (result: "stopped" | "not-running" | "still-running"): Outcome => ({
      reply: { result, session_id: req.session_id },
      code: EXIT_OK,
    });
    if (!before.value) return reply("not-running");
    if (exact?.status === "gone") return reply("still-running");
    const ref: SessionRef =
      exact === null
        ? {
            sessionId: req.session_id,
            name: `devd-${req.session_id}`,
            runtime: "claude",
            // Must match `unitName` in sessions/claude/launch.ts, which this layer may not import.
            handle: `devd-session-${req.session_id}`,
          }
        : refOf(exact);
    const stopped = await runner.stop(ref);
    if (!stopped.ok) return failed(describeSessionError(stopped.error));
    // A unit that had ended by itself may leave processes that still list the id: sweep them.
    const swept = stopped.value === "already-ended" ? await runner.sweep?.(ref) : undefined;
    if (swept?.ok === false) return failed(describeSessionError(swept.error));
    const after = await shown();
    if (!after.ok) return failed(after.error);
    return reply(after.value ? "still-running" : "stopped");
  } finally {
    lock.value.release();
  }
}

/**
 * Kills the processes a session's unit left behind, once its unit has ended. The runner
 * reads the unit first and kills nothing while it runs, so a resumed session is safe. The
 * sessions lock is held, as for a stop, so no spawn runs between the read and the kill.
 */
async function sweep(
  req: z.infer<typeof SessionRequest>,
  o: Opened,
  deps: CliDeps,
): Promise<Outcome> {
  const row = o.store.getSession(req.session_id);
  if (row === null) return unknown(req.session_id);
  const lock = await sessionsLock({ lockDir: o.lockDir, clock: deps.clock });
  if (!lock.ok) return failed(`another devd spawn is running: ${lock.error}`);
  try {
    const runner = runnerOf(o, deps);
    if (runner.sweep === undefined)
      return { reply: { result: "swept", session_id: row.session_id, killed: 0 }, code: EXIT_OK };
    const swept = await runner.sweep(refOf(row));
    if (!swept.ok) return failed(describeSessionError(swept.error));
    return {
      reply: { result: "swept", session_id: row.session_id, killed: swept.value },
      code: EXIT_OK,
    };
  } finally {
    lock.value.release();
  }
}

async function resumeReadiness(row: SessionRow, o: Opened, deps: CliDeps): Promise<string | null> {
  if (row.role !== "engineer") return null;
  const status = row.status === "running" ? await runnerOf(o, deps).status(statusRefOf(row)) : null;
  if (status?.ok && status.value !== "stopped") return null;
  if (row.project === null)
    return "the engineer has no recorded project; correct the session configuration";
  const refusal = projectRefusal(o.config, row.project);
  if (refusal !== null) return refusal;
  const main = mainCheckout(row.cwd);
  const repo = existsSync(row.cwd) ? row.cwd : main.ok ? main.value : row.cwd;
  const refused = await refuseOnPreflight(
    repo,
    "engineer",
    o.logger,
    { ...deps, cwd: repo },
    undefined,
    o.config.projects?.[row.project]?.min_engineer_cores,
    [],
    usesCodexSession(row) ? "codex" : "claude",
  );
  if (refused !== null) return refused;
  if (row.card_id !== null && o.store.getWorktree(row.card_id, "hq")?.retained === true)
    return null;
  return refuseOnPreflight(repo, "engineer", o.logger, { ...deps, cwd: repo }, "setup");
}

/**
 * Makes the missing worktrees of the other repos of the card again, for a session that is
 * gone or whose unit has ended with its row still running; the session's own worktree must
 * exist. Returns the refusal, or null.
 */
async function otherWorktrees(row: SessionRow, o: Opened, deps: CliDeps): Promise<string | null> {
  if (row.status === "running") {
    const status = await runnerOf(o, deps).status(statusRefOf(row));
    if (!(status.ok && status.value === "stopped")) return null;
  } else if (row.status !== "gone") return null;
  const git = deps.git({ clock: deps.clock, logger: o.logger, env: {} });
  const made = await recreateOthers(row, git, o.store);
  return made.ok ? null : made.error;
}

/** The longest the strict liveness probe of a resume may take; it is well inside HQ's call limit. */
const RESUME_PROBE_MS = 10_000;

/** The `already-running` reply for a row that says running and whose strict probe is live. */
async function alreadyRunning(row: SessionRow, o: Opened, deps: CliDeps): Promise<Outcome | null> {
  if (row.status !== "running") return null;
  const live = await runnerOf(o, deps).probeLive?.(probeRefOf(row, o.store), {
    timeoutMs: RESUME_PROBE_MS,
  });
  const hash = o.store.sessionSecretHash(row.session_id);
  if (!(live?.ok && live.value === true) || hash === null) return null;
  if (usesCodexSession(row) && !codexResumeConfirmed(row, o.store, hash))
    return unconfirmedCodexResume(hash);
  return {
    reply: {
      result: "already-running",
      session_id: row.session_id,
      name: row.name,
      secret_hash: hash,
    },
    code: EXIT_OK,
  };
}

function codexResumeConfirmed(row: SessionRow, store: Store, hash: string): boolean {
  return (
    row.native_session_id !== undefined &&
    store.codexStartConfirmed(row.session_id, row.native_session_id, hash)
  );
}

function unconfirmedCodexResume(hash: string): Outcome {
  const out = failed("the resumed Codex process did not authenticate its expected conversation");
  return { ...out, reply: { ...out.reply, secret_hash: hash } };
}

async function awaitCodexResume(
  row: SessionRow,
  store: Store,
  clock: CliDeps["clock"],
  hash: string,
) {
  const deadline = clock.now() + RESUME_PROBE_MS;
  while (!codexResumeConfirmed(row, store, hash)) {
    if (clock.now() >= deadline) return false;
    await clock.sleep(100);
  }
  return true;
}

/**
 * The refusal of a resume whose choice the running session does not have: it runs from an
 * earlier resume whose reply was lost, so this resume launched nothing. Null when the running
 * session has every chosen tool and the chosen model, or when nothing was chosen.
 */
function choiceRunning(req: z.infer<typeof ResumeRequest>, row: SessionRow): Outcome | null {
  const tools = row.extra_tools ?? [];
  const missing = (req.extra_tools ?? []).filter((t) => !tools.includes(t));
  const model = req.model !== undefined && req.model !== row.launch_model;
  if (missing.length === 0 && !model) return null;
  return failed(
    `${row.name} already runs without the chosen ${missing.length > 0 ? `tools ${missing.join(", ")}` : `model ${req.model}`}; stop it and resume again`,
  );
}

/** `alreadyRunning`, refused when the running session lacks the request's choice. */
async function runningWithChoice(
  req: z.infer<typeof ResumeRequest>,
  row: SessionRow | null,
  o: Opened,
  deps: CliDeps,
): Promise<Outcome | null> {
  const running = row === null ? null : await alreadyRunning(row, o, deps);
  return running === null || row === null ? null : (choiceRunning(req, row) ?? running);
}

/** The lifecycle choice of a worker resume request; empty when it names none. */
function resumeChoiceOf(req: z.infer<typeof ResumeRequest>): { choice?: LaunchChoice } {
  if (req.extra_tools === undefined && req.model === undefined) return {};
  return {
    choice: {
      ...(req.extra_tools === undefined ? {} : { extraTools: req.extra_tools }),
      ...(req.model === undefined ? {} : { model: req.model }),
    },
  };
}

/**
 * A failed resume's reply. While a unit of the session runs, it carries the hash of the secret
 * that unit got: HQ stores it, so a repeat of a failed resume ends with the same hash too.
 */
async function failedResume(
  error: Parameters<typeof describeLifecycleError>[0],
  row: SessionRow,
  o: Opened,
  deps: CliDeps,
): Promise<Outcome> {
  const gone =
    error.kind === "session" &&
    error.error.kind === "resume-failed" &&
    error.error.conversationGone === true;
  const base = failed(describeLifecycleError(error));
  const out = gone ? { ...base, reply: { ...base.reply, conversation_gone: true } } : base;
  const status = await runnerOf(o, deps).status(statusRefOf(row));
  const hash = o.store.sessionSecretHash(row.session_id);
  return hash === null || !status.ok || status.value === "stopped"
    ? out
    : { ...out, reply: { ...out.reply, secret_hash: hash } };
}

/** Worker dispatch uses the coordinator spec gate, including on a later public resume. */
function recordWorkerPlacement(o: Opened, session: string): void {
  if (o.config.hq === undefined) return;
  o.store.atomically(() => {
    const kind = "worker.placed-by-headquarters";
    if (o.store.eventWhere(kind, { session }, "newest") === null)
      o.store.appendEvent(kind, { session });
  });
}

async function resume(
  req: z.infer<typeof ResumeRequest>,
  o: Opened,
  deps: CliDeps,
): Promise<Outcome> {
  const choiceRefused = hqChoiceRefusal(req, deps);
  if (choiceRefused !== null) return choiceRefused;
  const row = o.store.getSession(req.session_id);
  if (row === null) return unknown(req.session_id);
  // A request repeated after a lost reply finds the session the first call resumed. HQ
  // compares the hash with the one it holds to tell that case from a session it knows.
  // Only the strict probe counts: a status read also says running for a state it cannot read.
  const running = await runningWithChoice(req, row, o, deps);
  if (running !== null) return running;
  const refusal = await resumeReadiness(row, o, deps);
  if (refusal !== null) return failed(refusal);
  const others = await otherWorktrees(row, o, deps);
  if (others !== null) return failed(others);
  // Saved before the resume hook runs, so the resumed session reads the current text.
  const card = cardRefSafe(row.card_id);
  if (req.card_text !== undefined && card.success) {
    o.store.saveCardText({
      card_id: card.data,
      ...req.card_text,
      saved_at: deps.clock.now(),
    });
  }
  recordWorkerPlacement(o, row.session_id);
  const res = await resumeSession(
    {
      session: row.session_id,
      message: req.message,
      env: deps.env,
      ...resumeChoiceOf(req),
      ...(req.conversation_id === undefined ? {} : { conversation: req.conversation_id }),
      ...(req.conversation_gone === undefined ? {} : { conversationGone: req.conversation_gone }),
    },
    resumeDeps(req, o, deps),
  );
  // A repeat that waited for the first call to end finds the session that call resumed.
  if (!res.ok) {
    const first = await runningWithChoice(req, o.store.getSession(row.session_id), o, deps);
    if (first !== null) return first;
    return first ?? (await failedResume(res.error, row, o, deps));
  }
  // resumeSession includes the saved card in the delivered continuation facts.
  if (req.card_text !== undefined && card.success)
    recordEngineerRead(o.store, card.data, req.card_text);
  return resumedReply(row, o.store, deps.clock);
}

async function resumedReply(
  row: SessionRow,
  store: Store,
  clock: CliDeps["clock"],
): Promise<Outcome> {
  const secretHash = store.sessionSecretHash(row.session_id);
  if (secretHash === null) return failed("the resumed session has no secret hash");
  if (usesCodexSession(row) && !(await awaitCodexResume(row, store, clock, secretHash)))
    return unconfirmedCodexResume(secretHash);
  return {
    reply: {
      result: "resumed",
      session_id: row.session_id,
      name: row.name,
      secret_hash: secretHash,
    },
    code: EXIT_OK,
  };
}

function projectRefusal(config: Config, project: string): string | null {
  const failures = configuredProjectFailures(config, project);
  if (failures.length > 0)
    return failures.map((f) => `${f.check}: ${f.detail}; fix: ${f.fix}`).join("\n");
  return null;
}

/** Reads a world-readable /proc file of a process; throws when it cannot. */
type ProcRead = (pid: number, file: "stat" | "comm" | "status" | "cmdline") => string;

const procRead: ProcRead = (pid, file) => readFileSync(`/proc/${pid}/${file}`, "utf8");

/** A tailscaled ancestor counts only when root owns it and its argv0 is tailscaled. */
function isTailscaled(read: ProcRead, pid: number): boolean {
  const uid = /^Uid:\s+(\d+)/m.exec(read(pid, "status"))?.[1];
  const argv0 = read(pid, "cmdline").split("\0")[0] ?? "";
  return uid === "0" && argv0.split("/").pop() === "tailscaled";
}

/**
 * True when a process above this one is an sshd or the root-owned tailscaled (Tailscale SSH);
 * a variable cannot fake it, and a process only named tailscaled does not count.
 */
export function sshdAbove(read: ProcRead = procRead, start: number = process.pid): boolean {
  let pid = start;
  for (let i = 0; i < 64 && pid > 1; i++) {
    try {
      const stat = read(pid, "stat");
      // The fields after the command name, which is in parentheses: state, then ppid.
      pid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      const comm = read(pid, "comm").trim();
      if (comm.startsWith("sshd")) return true;
      if (comm.startsWith("tailscaled") && isTailscaled(read, pid)) return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Clears the verify cap of a card in this host's store. The request holds the card and
 * nothing else; it is taken only from an ssh call outside a session, so a caller cannot claim a role.
 */
async function verifyReset(
  req: z.infer<typeof VerifyResetRequest>,
  o: Opened,
  deps: CliDeps,
): Promise<Outcome> {
  const id = deps.env.DEVD_SESSION_ID;
  // HQ's channel is an ssh command with HQ's key, so sshd is above this process; a variable
  // cannot say so. Like stop, resume and start, this trusts the ssh key and checks no more.
  if ((id !== undefined && id !== "") || !(deps.underSshd ?? sshdAbove)())
    return failed("a verify reset comes from HQ only");
  if (!o.store.verifyResettable(req.card, o.verifyFailureLimit))
    return { reply: { result: "cleared", expired: 0, kept: 0, nothing: true }, code: EXIT_OK };
  const { expired, kept } = o.store.resetVerifyBudget(req.card);
  return { reply: { result: "cleared", expired, kept }, code: EXIT_OK };
}

/**
 * Tools or a model beyond the role's own come from HQ only, which checked them against its
 * config. The rule is the one of a verify reset. Null: allowed, or nothing chosen.
 */
function hqChoiceRefusal(
  req: {
    readonly extra_tools?: readonly string[] | undefined;
    readonly model?: string | undefined;
  },
  deps: CliDeps,
): Outcome | null {
  if (req.extra_tools === undefined && req.model === undefined) return null;
  if (!fromHeadquarters(deps)) return failed("extra tools or a model come from HQ only");
  return null;
}

function fromHeadquarters(deps: CliDeps): boolean {
  return (deps.env.DEVD_SESSION_ID ?? "") === "" && (deps.underSshd ?? sshdAbove)();
}

/**
 * Records a session that moved here by rehome, as a gone row with its worktree, so a resume
 * finds it. Starts nothing. A repeat finds the row and changes nothing. A gone row left by an
 * earlier stay at another path is replaced, so the resume uses the new worktree.
 */
async function adopt(req: AdoptRequest, o: Opened): Promise<Outcome> {
  const known = o.store.getSession(req.session_id);
  if (known !== null && (known.status !== "gone" || known.cwd === req.cwd)) {
    if (known.verifier !== req.verifier || known.tester !== req.tester)
      return failed("the existing destination session has a different Engineer role");
    return { reply: { result: "already-known", session_id: req.session_id }, code: EXIT_OK };
  }
  const roles = {
    ...(req.verifier ? { verifier: req.verifier } : {}),
    ...(req.tester ? { tester: req.tester } : {}),
  };
  o.store.atomically(() => {
    if (known !== null) o.store.deleteSession(req.session_id);
    o.store.insertSession({
      session_id: req.session_id,
      name: req.name,
      role: "engineer",
      card_id: req.card,
      project: req.project,
      ...(req.repo_key === undefined ? {} : { repo_key: req.repo_key }),
      ...(req.clone_root === undefined ? {} : { clone_root: req.clone_root }),
      ...(req.extra_tools === undefined ? {} : { extra_tools: req.extra_tools }),
      ...(req.model === undefined ? {} : { launch_model: req.model }),
      ...roles,
      machine: HQ,
      runtime: "claude",
      handle: req.handle,
      cwd: req.cwd,
      status: "gone",
      started_at: req.started_at,
    });
    o.store.recordWorktree({
      card_id: req.card,
      machine: HQ,
      path: req.cwd,
      branch: worktreeBranch(req.card),
      created_at: req.started_at,
      ...(req.clone_root === undefined ? {} : { clone_root: req.clone_root }),
      ...(req.repo_key === undefined ? {} : { repo_key: req.repo_key }),
    });
  });
  return { reply: { result: "adopted", session_id: req.session_id }, code: EXIT_OK };
}

/** Codex starts only from HQ on a configured Linux worker. */
function workerStartRefusal(req: StartRequest, o: Opened, deps: CliDeps): Outcome | null {
  if (req.verifier === true && o.config.hq === undefined) {
    const refusal = verifierCallerRefusal(req.project, deps.env, o.store);
    if (refusal !== null) return failed(refusal);
  }
  if (req.launch?.runner === "codex") {
    if (
      o.config.engineer_runners?.codex === undefined ||
      (deps.probe ?? realProbe).platform !== "linux"
    )
      return failed(
        "Codex Engineer launch is unavailable on this worker; configure a dedicated Codex home on Linux",
      );
    if (req.model === undefined)
      return failed("Codex Engineer launch requires a pinned model from HQ");
  }
  return hqChoiceRefusal(req, deps);
}

/** The start: the existing steps in their order, after the shared open. */
async function startVerb(req: StartRequest, o: Opened, deps: CliDeps): Promise<Outcome> {
  const choiceRefused = workerStartRefusal(req, o, deps);
  if (choiceRefused !== null) return choiceRefused;
  const refused = await refuseOnPreflight(
    req.repo_path,
    "engineer",
    o.logger,
    {
      ...deps,
      cwd: req.repo_path,
    },
    undefined,
    o.config.projects?.[req.project]?.min_engineer_cores,
    [],
    req.launch?.runner,
  );
  if (refused !== null) return failed(refused);
  o.store.saveCardText({
    card_id: req.card,
    ...req.card_text,
    saved_at: deps.clock.now(),
  });
  // A long card text is written here, on the Engineer's own host: HQ's file is not.
  const full = fullCardText(req.card, req.card_text.title, req.card_text.description);
  let brief = req.brief;
  if (req.card_text.connection !== "" && full.length > BRIEF_FILE_THRESHOLD) {
    const written = writeBriefFile(req.card, full, o.home);
    if (!written.ok)
      return failed(`could not write the brief file for card ${req.card}: ${written.error}`);
    brief = briefMessage(req.card, written.value);
  }
  const watch = watched(runnerOf(o, deps));
  const spawnDeps: SpawnDeps = {
    store: o.store,
    projects: o.config.projects,
    runner: watch.runner,
    clock: deps.clock,
    logger: o.logger,
    lockDir: o.lockDir,
    rolesDir: join(o.home, "roles"),
    exec: deps.exec,
    goneBudgetMs: deps.goneBudgetMs,
    worktreeGitTimeoutMs: deps.worktreeGitTimeoutMs,
    slots: ledgerOf(o, deps),
    machines: o.machines,
    onWorker: true,
  };
  // The checks of the machine needs run once per start; HQ stores what they found.
  const checks = await runMachineNeeds(
    req.machine_needs ?? [],
    shellRunner(req.repo_path, { clock: deps.clock, logger: o.logger, exec: deps.exec }),
  );
  recordWorkerPlacement(o, req.attempt);
  const started = await startWorker(
    { ...req, brief },
    spawnDeps,
    watch.started,
    deps.env,
    "hq",
    async () => {
      const refusal = projectRefusal(o.config, req.project);
      if (refusal !== null) return refusal;
      if (req.existing_worktree !== undefined) return null;
      return refuseOnPreflight(
        req.repo_path,
        "engineer",
        o.logger,
        { ...deps, cwd: req.repo_path },
        "setup",
      );
    },
  );
  return checks.length === 0 || started.code !== EXIT_OK
    ? started
    : { ...started, reply: { ...started.reply, machine_checks: checks } };
}

/** Inspect an existing launch without running preflight or starting an Engineer. */
async function startReceipt(req: StartReceiptRequest, o: Opened, deps: CliDeps): Promise<Outcome> {
  const lock = await sessionsLock({ lockDir: o.lockDir, clock: deps.clock });
  if (!lock.ok) return failed(`another devd spawn is running: ${lock.error}`);
  try {
    const row = o.store.getSession(req.attempt);
    const runner = runnerOf(o, deps);
    const retire = req.retire_if_absent ? () => retireAbsentStart(req, o.store, runner) : undefined;
    if (row === null) return retire ? await retire() : unknown(req.attempt);
    if (row.card_id !== req.card || row.project !== req.project)
      return failed("the existing attempt belongs to a different card or project");
    const mismatch = startIdentityMismatch(req, row);
    if (mismatch !== null) return failed(mismatch);
    return await probeStartReceipt(req, row, o.store, runner, retire);
  } finally {
    lock.value.release();
  }
}

async function probeStartReceipt(
  req: StartReceiptRequest,
  row: SessionRow,
  store: Store,
  runner: SessionRunner,
  retire: (() => Promise<Outcome>) | undefined,
): Promise<Outcome> {
  if (row.status !== "running") return retire ? retire() : failed("attempt ended");
  const probe = await runner.probeLive?.(probeRefOf(row, store), { timeoutMs: 3_000 });
  if (probe === undefined) return failed("the runner has no strict liveness probe");
  if (!probe.ok) return failed(describeSessionError(probe.error));
  if (probe.value === false) return retire ? retire() : unknown(req.attempt);
  return startReply(req, store, "already-running", true);
}

/** Called under the worker sessions lock, so a delayed start must see the retirement. */
async function retireAbsentStart(
  req: StartReceiptRequest,
  store: Store,
  runner: SessionRunner,
): Promise<Outcome> {
  const retired: Outcome = {
    reply: { result: "retired", session_id: req.attempt },
    code: EXIT_OK,
  };
  if (store.eventsWithKey("spawn.attempt-retired", req.attempt).length !== 0) return retired;
  if ((await runner.attemptUnitAbsent?.(req.attempt)) !== true) return unknown(req.attempt);
  const listed = await runner.machineSessions();
  if (!listed.ok) return failed(describeSessionError(listed.error));
  if (listed.value.some((session) => session.sessionId === req.attempt))
    return unknown(req.attempt);
  store.appendEvent("spawn.attempt-retired", {
    key: req.attempt,
    project: req.project,
    card: req.card,
  });
  return retired;
}

// A Map, so that a verb named like an object property is still unknown.
const VERBS = new Map<string, Verb>([
  ["start", verb(StartRequest, startVerb)],
  ["start-receipt", verb(StartReceiptRequest, startReceipt)],
  ["adopt", verb(AdoptRequest, adopt)],
  ["live", verb(LiveRequest, live)],
  ["status", verb(SessionRequest, status)],
  ["probe-live", verb(ProbeLiveRequest, probeLive)],
  ["usage", verb(SessionRequest, usage)],
  ["buckets", verb(SessionRequest, buckets)],
  ["messages", verb(MessagesRequest, messages)],
  ["idle", verb(SessionRequest, idle)],
  ["pane", verb(PaneRequest, pane)],
  ["keys", verb(KeysRequest, keys)],
  ["activity", verb(SessionRequest, activity)],
  ["scan", verb(ScanRequest, scan)],
  ["snapshot", verb(SnapshotRequest, snapshot)],
  ["stop", verb(SessionRequest, stop)],
  ["stop-unit", verb(SessionRequest, stopUnit)],
  ["codex-stop", verb(CodexAttemptRequest, stopUnit)],
  ["codex-cleanup", verb(CodexCleanupRequest, cleanCodexAttempt)],
  ["codex-publish", verb(CodexPublishRequest, codexPublish)],
  ["codex-bundle", verb(CodexBundleRequest, codexBundle)],
  ["codex-verify", verb(CodexVerifyRequest, codexGate)],
  ["codex-review", verb(CodexReviewRequest, codexGate)],
  ["codex-verification", verb(CodexVerificationRequest, codexVerification)],
  ["sweep", verb(SessionRequest, sweep)],
  ["resume", verb(ResumeRequest, resume)],
  ["login", verb(LoginRequest, login)],
  ["needs-check", verb(NeedsCheckRequest, needsCheck)],
  ["credential-check", verb(CredentialCheckRequest, credentialCheck)],
  ["check-run", verb(CheckRunRequest, checkRun)],
  ["base-check", verb(BaseCheckRequest, baseCheck)],
  ["verify-reset", verb(VerifyResetRequest, verifyReset)],
  ["verify-live", verb(VerifyResetRequest, verifyLive)],
]);

/** `devd worker <verb>`: what a machine runs for HQ. */
export async function workerCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const [name, ...rest] = args;
  const verbRun = name === undefined ? undefined : VERBS.get(name);
  if (verbRun === undefined || rest.length > 0) {
    deps.err(`devd worker: unknown command\n${USAGE}`);
    return EXIT_USAGE;
  }
  return verbRun(deps);
}
