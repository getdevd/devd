import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ZodType, z } from "zod";
import type { Clock } from "../../core/clock.ts";
import type { EffortLevel, LaunchLimits } from "../../core/config.ts";
import type { Logger } from "../../core/log.ts";
import { err, ok, type Result } from "../../core/result.ts";
import {
  describeRunError,
  type RunDeps,
  type RunError,
  type RunOutput,
  type RunRequest,
  run,
} from "../../core/run.ts";
import { SessionUsage } from "../../core/store.ts";
import { checkCodexEngineer, failure } from "../codex/engineer-check.ts";
import { writeCodexGitWrapper } from "../codex/git-wrapper.ts";
import { codexLaunch, codexSettingsRefusal, unsupportedCodexSettings } from "../codex/launch.ts";
import { openCodexStagingRecord } from "../codex/staging-record.ts";
import { findCodexTranscript, measureCodexTranscript } from "../codex/transcript.ts";
import { commandCut, sweepMs } from "../command-cut.ts";
import { type OnceEnd, onceTrace } from "../once-trace.ts";
import {
  addRunDir,
  CREDENTIAL_VARIABLES,
  describeSessionError,
  passedEnv,
  type RunDirHelpers,
  type SegmentReader,
  type SessionError,
  type SessionRef,
  type SessionRunner,
  type SessionRunnerFactory,
  type SessionSpec,
  type SessionTarget,
  type StopOutcome,
  sessionBaseEnv,
  sessionEnv,
  sessionName,
  type TranscriptReader,
  VERIFIER_STAGING_VARIABLES,
  writeGitTemplate,
} from "../runner.ts";
import { SESSION_SECRET_VARIABLE } from "../secret.ts";
import { ENDED_AT_ONCE, survivesStartup } from "../startup.ts";
import { bucketsOfFiles } from "./buckets.ts";
import {
  claudeLaunch,
  type LaunchPlan,
  memoryArgs,
  secretLoader,
  unitCommand,
  unitName,
  WORK_SLICE,
  WORK_SLICE_MAX,
} from "./launch.ts";
import { scanLiveSessions, sessionPids } from "./live-scan.ts";
import { modelOfUsage } from "./model-usage.ts";
import { scanOutside } from "./outside-scan.ts";
import {
  endedLines,
  PANE_END_FORMAT,
  PANE_FORMAT,
  PS_ARGS,
  parsePane,
  parsePaneEnd,
  tmuxName,
  toolRunning,
} from "./pane.ts";
import {
  describeWriteBoundary,
  SANDBOX_FINDING,
  type SandboxFinding,
  writeBoundary,
} from "./sandbox.ts";
import { timedMessages } from "./segments.ts";
import {
  claudeProjectsDir,
  conversationFiles,
  findTranscript,
  readSessionTranscript,
  transcriptUsage,
} from "./transcript.ts";
import { measureTail } from "./transcript-tail.ts";
import { trustSessionFolder, type trustWorktree } from "./trust.ts";

const START_TIMEOUT_MS = 60_000;
const STATUS_TIMEOUT_MS = 30_000;
const VERSION_TIMEOUT_MS = 15_000;
const STOP_TIMEOUT_MS = 60_000;
/**
 * A stop waits this long for the unit to end after the exit keys, before `systemctl stop`.
 * It stays well under the 30 s step budget of the tick, so a stop answers inside its step.
 */
export const EXIT_WAIT_MS = 10_000;
const EXIT_POLL_MS = 500;
/** One round of exit keys is read for this long before the next round is sent. */
const EXIT_ROUND_MS = 2_000;
/** The two presses of one round are this far apart: `claude` exits on a second press that follows soon. */
const EXIT_KEY_GAP_MS = 300;
/**
 * Sessions start with `--disable-slash-commands`, so `/exit` is plain text. Ctrl-C twice makes
 * `claude` exit by itself and remove its Remote Control entry; a busy session takes the first
 * press as an interrupt, so the round is sent again until the wait ends.
 */
const EXIT_KEY = "C-c";
/** A sweep re-reads the processes this many times, this far apart, before it fails. */
const SWEEP_CHECKS = 5;
const SWEEP_CHECK_MS = 200;
const DETACH_TIMEOUT_MS = 60_000;
const JOURNAL_TIMEOUT_MS = 5_000;
const PANE_TIMEOUT_MS = 10_000;

/**
 * The timeout of one terminal or process read: the caller's limit when it is shorter, so a
 * read never outlives the caller's own deadline, and at least 1 ms, since 0 means no timeout.
 */
const paneTimeoutMs = (limitMs: number | undefined): number =>
  Math.max(1, Math.min(PANE_TIMEOUT_MS, limitMs ?? Infinity));
/** A healthy launch has an active unit before its tmux session exists. */
const START_GRACE_MS = 60_000;
const JOURNAL_LINES = 5;
/** What tmux says when the session's server, session or pane is not there. */
const NO_PANE = /no server running|can't find (session|pane|window)|error connecting to/i;

/** The usage block of `claude -p --output-format json`; the cache counts may be absent. */
const OnceUsageBlock = z.object({
  input_tokens: z.number(),
  output_tokens: z.number(),
  cache_read_input_tokens: z.number().optional(),
  cache_creation_input_tokens: z.number().optional(),
});

/** systemctl is-active states that prove the unit has ended. Any other state keeps it running. */
const ENDED_STATES = new Set(["inactive", "failed"]);
/** What systemctl says when no user manager answers on the bus. */
const NO_USER_BUS = /failed to connect to (user )?(scope )?bus/i;
/** What systemctl says when the unit does not exist. */
const NO_UNIT = /not[- ](found|loaded)|could not be found/i;

/**
 * True when the projects folder can be read and holds no transcript of `conversation`. A
 * folder that is missing or cannot be read proves nothing, so the resume goes on.
 */
function transcriptGone(projectsDir: string, conversation: string): boolean {
  try {
    readdirSync(projectsDir);
    return findTranscript(projectsDir, conversation) === null;
  } catch {
    return false;
  }
}

/**
 * Why a resume cannot start before any launch, else null: a Codex session with no native
 * session ID, or a Claude resume that would continue a conversation with no transcript here.
 */
export function resumeRefusal(
  runtime: string,
  session: SessionRef,
  spec: SessionSpec,
  env: Readonly<Record<string, string | undefined>>,
): SessionError | null {
  if (runtime === "codex" && session.nativeSessionId === undefined)
    return {
      kind: "resume-failed",
      detail: "Codex session has no recorded native session ID",
    };
  if (runtime !== "claude" || spec.newConversationId !== undefined) return null;
  const stored = session.conversationId ?? session.sessionId;
  if (!transcriptGone(claudeProjectsDir(env), stored)) return null;
  return {
    kind: "resume-failed",
    detail: `the conversation file is gone: no transcript of conversation ${stored} on this machine`,
    conversationGone: true,
  };
}

export async function prepareCodexGit(
  lockDir: string,
  sessionId: string,
  worktree: string,
  env: Readonly<Record<string, string | undefined>>,
  deps: RunDeps,
): Promise<Result<{ bin: string; directory: string }, string>> {
  const git = Bun.which("git", { PATH: env.PATH ?? "" });
  if (git === null) return err("Git is unavailable on the Codex worker");
  const staging = await openCodexStagingRecord(lockDir, sessionId, worktree, deps, env);
  if (!staging.ok) return staging;
  const bin = join(lockDir, `codex-git-${sessionId}`);
  const wrapper = await writeCodexGitWrapper(bin, git, worktree, staging.value.directory);
  return wrapper.ok ? ok({ bin, directory: staging.value.directory }) : wrapper;
}

type ClaudeRunnerOptions = {
  readonly probeCurrent?: (session: SessionRef) => boolean;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly lockDir: string;
  /** Host facts of the `XDG_RUNTIME_DIR` default; a test replaces them. */
  readonly runDirHelpers?: RunDirHelpers;
  readonly model: string;
  /** Worker-owned Codex login directory. Unset keeps Codex launch disabled. */
  readonly codexHome?: string;
  readonly codexNetworkAccess?: boolean;
  /** Test seam for the worker filesystem and Git setup. */
  readonly prepareCodexGit?: typeof prepareCodexGit;
  readonly modelFor?: (target: SessionTarget) => string;
  readonly limits?: (role: SessionTarget["role"]) => LaunchLimits;
  readonly effort?: (
    role: SessionTarget["role"],
    target?: SessionTarget,
  ) => EffortLevel | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Makes the session id. Tests fix it. */
  readonly newId?: () => string;
  readonly sandbox?: SandboxFinding;
  /** Where processes are listed, to find a session that has no pane. Default: `/proc`. */
  readonly procDir?: string;
  /** Where the load average is read. Default: `/proc/loadavg`. */
  readonly loadavgPath?: string;
  /** Default: this machine's platform. Memory limits are set on Linux only. */
  readonly platform?: string;
  /** Starts a process. Tests pass a fake, so no unit ever starts. */
  readonly exec?: (req: RunRequest, deps: RunDeps) => Promise<Result<RunOutput, RunError>>;
  /** Kills one process for the command cut of a one-shot call. Tests pass a recorder. */
  readonly killPid?: (pid: number) => void;
  /** Where a failed one-shot call keeps its trace (`~/.devd/once-trace`); unset: no trace. */
  readonly traceDir?: string;
  /** Marks a working directory as trusted. Tests pass a recorder to see who calls it. */
  readonly trust?: typeof trustWorktree;
};

/** SIGKILLs each pid and counts those it killed; a process that ended by itself is not counted. */
function killAll(pids: readonly number[]): Result<number, SessionError> {
  let killed = 0;
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
      killed++;
    } catch (e) {
      if (e instanceof Error && "code" in e && e.code === "ESRCH") continue;
      const why = e instanceof Error ? e.message : String(e);
      return err({ kind: "sweep-failed", detail: `could not kill process ${pid}: ${why}` });
    }
  }
  return ok(killed);
}

const otherThanDevd = (pids: readonly number[]): number[] => pids.filter((p) => p !== process.pid);

/**
 * Kills what `scan` finds and counts it. The kill is proved only when a later scan finds no
 * session process; a process that stays, or one that appears, is killed again, and after
 * `SWEEP_CHECKS` reads a survivor is an error, so the caller tries again.
 */
async function killSession(
  scan: () => Result<number[], string>,
  clock: Clock,
): Promise<Result<number, SessionError>> {
  const found = scan();
  if (!found.ok) return err({ kind: "sweep-failed", detail: found.error });
  let seen = otherThanDevd(found.value);
  if (seen.length === 0) return ok(0);
  let total = 0;
  for (let i = 0; i <= SWEEP_CHECKS; i++) {
    // A process that ended by itself may have left a child: every kill try is followed by a rescan.
    const killed = killAll(seen);
    if (!killed.ok) return killed;
    total += killed.value;
    await clock.sleep(SWEEP_CHECK_MS);
    const left = scan();
    if (!left.ok) return err({ kind: "sweep-failed", detail: left.error });
    seen = otherThanDevd(left.value);
    if (seen.length === 0) return ok(total);
  }
  return err({ kind: "sweep-failed", detail: "a session process survived the kill" });
}

/** True for a killed process that only waits for its parent to reap it: it runs no code. */
function zombie(pid: number): boolean {
  try {
    // Field 3 of the stat line, after the command name in parentheses, is the state.
    return /\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false; // no /proc (macOS): the process counts as alive
  }
}

/** The pids of `pids` that still exist. */
function alive(pids: readonly number[]): number[] {
  return pids.filter((pid) => {
    try {
      process.kill(pid, 0);
      return !zombie(pid);
    } catch (e) {
      return !(e instanceof Error && "code" in e && e.code === "ESRCH");
    }
  });
}

function definedEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v;
  return out;
}

/**
 * Observes the Linux unit and tmux session named by this session ID. These names are
 * reused on resume, so a positive result does not identify the current attempt.
 */
export async function probeLinuxSession(
  session: SessionRef,
  deps: Pick<ClaudeRunnerOptions, "clock" | "logger" | "env" | "exec">,
  opts?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
): Promise<Result<boolean, SessionError>> {
  if (opts?.timeoutMs !== undefined && !(opts.timeoutMs > 0))
    return err({ kind: "status-failed", detail: "probe timeout must be a positive number" });
  if (!["claude", "codex"].includes(session.runtime)) return ok(false);
  const { clock, logger } = deps;
  const limit = Math.min(5_000, opts?.timeoutMs ?? 5_000);
  const deadline = clock.now() + limit;
  const controller = new AbortController();
  const abort = () => controller.abort();
  opts?.signal?.addEventListener("abort", abort, { once: true });
  if (opts?.signal?.aborted) abort();
  const cancelTimer = clock.timer(Math.max(0, limit), abort);
  const failed = (detail: string): Result<never, SessionError> =>
    err({ kind: "status-failed", detail });
  const expired = () => controller.signal.aborted || clock.now() >= deadline;
  const observe = async (cmd: string, args: string[]): Promise<Result<RunOutput, SessionError>> => {
    if (expired()) return failed("observation cancelled or timed out");
    try {
      const result = await (deps.exec ?? run)(
        {
          cmd,
          args,
          env: definedEnv(deps.env),
          purpose: `session: probe ${session.name}`,
          timeoutMs: Math.max(1, Math.floor(deadline - clock.now())),
        },
        { clock, logger, signal: controller.signal },
      );
      if (expired()) return failed("observation cancelled or timed out");
      if (!result.ok) return failed(describeRunError(result.error));
      if (
        result.value.timedOut ||
        result.value.signal !== null ||
        result.value.truncated ||
        result.value.exitCode === null
      )
        return failed("observation interrupted or unreadable");
      return ok(result.value);
    } catch (e) {
      return failed(e instanceof Error ? e.message : String(e));
    }
  };
  try {
    const unit = await observe("systemctl", ["--user", "is-active", unitName(session.sessionId)]);
    if (!unit.ok) return unit;
    const state = unit.value.stdout.trim();
    if (state === "") return failed("unreadable unit state");
    if (unit.value.exitCode !== 0 || state !== "active") return ok(false);
    const tmux = tmuxName(session.sessionId);
    const pane = await observe("tmux", ["-L", tmux, "has-session", "-t", `=${tmux}`]);
    if (!pane.ok) return pane;
    return ok(pane.value.exitCode === 0);
  } finally {
    cancelTimer();
    opts?.signal?.removeEventListener("abort", abort);
  }
}

const ONCE_PURPOSE = "session: one-shot structured call";

/** The answer of a one-shot call from its process result. */
function onceResult<T>(
  res: Result<RunOutput, RunError>,
  schema: ZodType<T>,
): Result<{ value: T; usage: SessionUsage }, SessionError> {
  if (res.ok && res.value.timedOut) return onceFailed("timed out");
  // A call that ends on an error result (a usage limit, for one) names it on stdout, also with
  // a nonzero exit: that text is read before the stderr or the exit code.
  const reported = res.ok && res.value.exitCode !== 0 ? reportedError(res.value.stdout) : null;
  if (reported !== null) return onceFailed(reported);
  const failed = failure(res);
  if (failed !== null || !res.ok) return onceFailed(`process failed: ${failed ?? ""}`);
  return parseOnceOutput(res.value.stdout, schema);
}

/** How a failed one-shot call ended, for its trace. */
function onceEnd(res: Result<RunOutput, RunError>): OnceEnd {
  if (!res.ok) return { outcome: "spawn-failed", pid: null, stdoutBytes: 0, stderrBytes: 0 };
  const out = res.value;
  return {
    outcome: out.timedOut ? "timeout" : out.exitCode === 0 ? "no-answer" : "exit-code",
    pid: out.pid,
    stdoutBytes: Buffer.byteLength(out.stdout),
    stderrBytes: Buffer.byteLength(out.stderr),
  };
}

function onceFailed(detail: string): Result<never, SessionError> {
  return err({ kind: "once-failed", detail });
}

/** The output document of `claude --print --output-format json`; only these fields are read. */
const OnceDocument = z.object({
  is_error: z.boolean().optional(),
  structured_output: z.unknown(),
  usage: z.unknown(),
  modelUsage: z.unknown().optional(),
});

/** The longest part of an error result that a failure detail keeps. */
const REPORTED_CHARS = 300;

/** The detail of a result object that is an error with a text, else null. */
function reportedError(stdout: string): string | null {
  try {
    const doc = ErrorResult.safeParse(JSON.parse(stdout));
    if (!doc.success || doc.data.is_error !== true || typeof doc.data.result !== "string")
      return null;
    return `process failed: the call reported an error: ${doc.data.result.slice(0, REPORTED_CHARS)}`;
  } catch {
    return null;
  }
}

/** The fields of an error result that `reportedError` reads. */
const ErrorResult = z.object({ is_error: z.unknown(), result: z.unknown() });

function parseOnceOutput<T>(
  stdout: string,
  schema: ZodType<T>,
): Result<
  { readonly value: T; readonly usage: SessionUsage; readonly model?: string },
  SessionError
> {
  let json: unknown;
  try {
    json = JSON.parse(stdout);
  } catch {
    return onceFailed("not JSON: the output is not a JSON document");
  }
  const reported = reportedError(stdout);
  if (reported !== null) return onceFailed(reported);
  const doc = OnceDocument.safeParse(json);
  if (!doc.success) return onceFailed("no structured result: the output is not a JSON object");
  if (doc.data.is_error === true) return onceFailed("process failed: the call reported an error");
  if (doc.data.structured_output === undefined || doc.data.structured_output === null)
    return onceFailed("no structured result: structured_output is missing");
  const value = schema.safeParse(doc.data.structured_output);
  if (!value.success) return onceFailed(`schema: ${value.error.message}`);
  const usage = onceUsage(doc.data.usage);
  const model = modelOfUsage(doc.data.modelUsage);
  return usage.ok
    ? ok({ value: value.data, usage: usage.value, ...(model === undefined ? {} : { model }) })
    : usage;
}

/** The usage block mapped to the store's columns; an omitted cache count is 0. */
function onceUsage(raw: unknown): Result<SessionUsage, SessionError> {
  const block = OnceUsageBlock.safeParse(raw);
  if (!block.success)
    return onceFailed("usage: input_tokens and output_tokens are required numbers");
  const usage = SessionUsage.safeParse({
    input_tokens: block.data.input_tokens,
    cache_read_tokens: block.data.cache_read_input_tokens ?? 0,
    cache_creation_tokens: block.data.cache_creation_input_tokens ?? 0,
    output_tokens: block.data.output_tokens,
  });
  return usage.success
    ? ok(usage.data)
    : onceFailed("usage: each count must be a non-negative integer");
}

/** A resume continues the stored conversation, unless the spec starts a new one. */
export function conversationOf(spec: SessionSpec, resume: SessionRef | undefined) {
  const conversationId = spec.newConversationId ?? resume?.conversationId;
  return {
    resume: resume !== undefined && spec.newConversationId === undefined,
    ...(conversationId === undefined ? {} : { conversationId }),
  };
}

/**
 * Puts the caller's session secret, if it has one, in a 0600 file a detached unit's process
 * reads and removes: the secret is never in the unit env or on a command line. Returns the
 * file's path, or null without a secret.
 */
export function stashSecret(
  env: Readonly<Record<string, string | undefined>>,
  lockDir: string,
): Result<string | null, string> {
  const secret = env[SESSION_SECRET_VARIABLE];
  if (secret === undefined || secret === "") return ok(null);
  const path = join(lockDir, `secret-handoff-${crypto.randomUUID()}`);
  try {
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(path, secret, { mode: 0o600 });
    return ok(path);
  } catch {
    try {
      rmSync(path, { force: true });
    } catch {
      // A path that cannot be removed holds no file of ours.
    }
    return err("cannot write the secret file");
  }
}

/**
 * The allowlisted variables, the HQ key id, plus the caller's identity under other names: with
 * `DEVD_SESSION_ID` itself the handoff would refuse as running inside the session it stops.
 */
export function detachedEnv(
  source: Readonly<Record<string, string | undefined>>,
  helpers?: RunDirHelpers,
): Record<string, string> {
  const env = passedEnv(source);
  addRunDir(env, helpers);
  for (const name of ["DEVD_SESSION_ID", "DEVD_ROLE", "DEVD_CARD"]) {
    const value = source[name];
    if (value !== undefined && value !== "") env[`DEVD_HANDOFF_${name.slice(5)}`] = value;
  }
  // A devd with its own home finishes its background work in that home.
  const home = source.DEVD_HOME;
  if (home !== undefined && home !== "") env.DEVD_HOME = home;
  // The key id of an HQ-issued key is no secret; its secret goes by `stashSecret`.
  const key = source.DEVD_HQ_KEY;
  if (key !== undefined && key !== "") env.DEVD_HQ_KEY = key;
  return env;
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Writes the files a launch plan names (secret, first message), mode 0600. A file left
 * from an earlier launch is removed first, so its old mode never applies.
 */
export function writePlanFiles(plan: LaunchPlan, lockDir: string): void {
  mkdirSync(lockDir, { recursive: true });
  for (const file of [plan.secretFile, plan.varsFile, plan.messageFile, plan.instructionsFile]) {
    if (file === undefined) continue;
    rmSync(file.path, { force: true });
    writeFileSync(file.path, file.content, { mode: 0o600, flag: "wx" });
  }
}

export function removePlanFiles(plan: LaunchPlan): void {
  for (const file of [plan.secretFile, plan.varsFile, plan.messageFile, plan.instructionsFile])
    if (file !== undefined) rmSync(file.path, { force: true });
}

/** Removes the launch files of a session (secret, first message, role), whichever exist. */
export function removeLaunchFiles(lockDir: string, sessionId: string): void {
  for (const name of ["secret", "secret.vars", "message", "instructions"])
    rmSync(
      join(lockDir, name === "secret.vars" ? `secret-${sessionId}.vars` : `${name}-${sessionId}`),
      {
        force: true,
      },
    );
}

/**
 * Claude Code sessions on Linux, each in its own systemd user unit. Before a session
 * starts or resumes, the runner marks its working directory as trusted, and for an
 * Engineer it first checks the machine's write boundary. `stop` stops the unit (tmux and
 * claude with it); `resume` starts a new unit that continues the same conversation.
 * `detach` runs devd in a unit of its own, which a session's stop does not reach.
 */
/** The CLI whose process list `toolRunning` reads: Codex only for a session launched as Codex. */
const processRunner = (session: SessionRef): "claude" | "codex" =>
  (session.launchRunner ?? session.runtime) === "codex" ? "codex" : "claude";

/** What a Codex launch check needs. On macOS it also names the exact settings of the launch. */
export type CodexCheck = {
  readonly platform: string;
  readonly home: string | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly limits: LaunchLimits | undefined;
  readonly effort: EffortLevel | undefined;
  readonly network: boolean;
  readonly exec: (req: RunRequest, deps: RunDeps) => Promise<Result<RunOutput, RunError>>;
  readonly clock: Clock;
  readonly logger: Logger;
  /** macOS: the permission settings of the launch, and a new folder outside its writable roots. */
  readonly macos?: { readonly settings: readonly string[]; readonly outside: string };
};

/** Why a Codex Engineer cannot launch here, or null when the sandbox and the hooks hold. */
export async function checkCodexLaunch(spec: SessionSpec, c: CodexCheck): Promise<string | null> {
  const { home, clock, logger } = c;
  const supported = c.platform === "linux" || (c.platform === "darwin" && c.macos !== undefined);
  if (!supported || home === undefined) return "Codex Engineer launch is disabled on this worker";
  if (spec.target.role !== "engineer" || spec.target.model === undefined)
    return "Codex Engineer launch requires a pinned model";
  const refusal = codexSettingsRefusal(unsupportedCodexSettings(spec, c.limits, c.effort));
  if (refusal !== null) return refusal;
  const checked = await checkCodexEngineer({
    platform: c.platform,
    home,
    cwd: spec.cwd,
    env: c.env,
    network: c.network,
    exec: c.exec,
    clock,
    logger,
    ...(c.macos === undefined ? {} : { macos: c.macos }),
  });
  return checked === null ? null : checked.reason;
}

export function createClaudeRunner(opts: ClaudeRunnerOptions): SessionRunner & TranscriptReader {
  const { clock, logger } = opts;
  const exec = opts.exec ?? run;
  const newId = opts.newId ?? (() => crypto.randomUUID());
  const sandbox = opts.sandbox ?? SANDBOX_FINDING;
  const platform = opts.platform ?? process.platform;

  /**
   * Caps `WORK_SLICE` before a unit joins it. `--runtime` leaves no file behind, and a
   * restarted user manager gets the cap again at the next launch. A failure is a warning:
   * the launch goes on and the next one tries again; `devd doctor` shows the gap.
   */
  async function capWorkSlice(args: readonly string[]): Promise<void> {
    if (!args.includes(`--slice=${WORK_SLICE}`)) return;
    const res = await exec(
      {
        cmd: "systemctl",
        args: ["--user", "set-property", "--runtime", WORK_SLICE, `MemoryMax=${WORK_SLICE_MAX}`],
        env: definedEnv(opts.env),
        purpose: "session: cap the work slice",
        timeoutMs: JOURNAL_TIMEOUT_MS,
      },
      { clock, logger },
    );
    const failed = failure(res);
    if (failed !== null)
      logger.log({
        kind: "message",
        level: "warn",
        text: `the work slice cap was not set: ${failed}`,
      });
  }

  async function prepare(spec: SessionSpec): Promise<Result<void, SessionError>> {
    // The write boundary is an Engineer rule: TL and EM sessions write no code.
    if (spec.target.role === "engineer") {
      const boundary = writeBoundary(sandbox, spec.env);
      if (boundary.kind === "sandbox-missing")
        return err({ kind: "sandbox-missing", detail: describeWriteBoundary(boundary) });
    }
    const trusted = await trustSessionFolder(spec, opts.lockDir, clock, opts.trust);
    if (!trusted.ok) return trusted;
    return ok(undefined);
  }

  /** Runs `claude --version` as the session would, so a missing runtime gets a named reason. */
  async function checkClaude(spec: SessionSpec, sessionId: string): Promise<string | null> {
    const env = sessionEnv(spec, sessionId);
    const res = await exec(
      {
        cmd: "claude",
        args: ["--version"],
        env,
        purpose: `session: check claude for ${sessionName(spec.target)}`,
        timeoutMs: VERSION_TIMEOUT_MS,
      },
      { clock, logger },
    );
    const failed = failure(res);
    if (failed === null) return null;
    const last = failed.split("\n").slice(-5).join("\n");
    return `claude cannot start with this PATH: ${last}`;
  }

  const checkCodex = (spec: SessionSpec) =>
    checkCodexLaunch(spec, {
      platform,
      home: opts.codexHome,
      env: opts.env,
      limits: opts.limits?.("engineer"),
      effort: opts.effort?.("engineer", spec.target),
      network: opts.codexNetworkAccess === true,
      exec,
      clock,
      logger,
    });

  const runDeps = (signal?: AbortSignal) => ({ clock, logger, ...(signal ? { signal } : {}) });

  /** True only when the unit is past its start grace and tmux proves the session missing; any other read keeps "running". */
  async function tmuxMissing(
    session: SessionRef,
    limitMs: number | undefined,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (signal?.aborted || (limitMs !== undefined && limitMs <= 0)) return false;
    const since = session.startedAtMs;
    if (since === undefined || clock.now() - since <= START_GRACE_MS) return false;
    const tmux = tmuxName(session.sessionId);
    const has = await exec(
      {
        cmd: "tmux",
        args: ["-L", tmux, "has-session", "-t", tmux],
        env: definedEnv(opts.env),
        purpose: `session: has-session of ${session.name}`,
        timeoutMs: paneTimeoutMs(limitMs),
      },
      runDeps(signal),
    );
    return (
      has.ok && !has.value.timedOut && has.value.exitCode !== 0 && NO_PANE.test(has.value.stderr)
    );
  }

  /** Presses one named key in the session's pane (`C-c`); true when tmux took it. */
  async function pressKey(session: SessionRef, key: string, limitMs: number): Promise<boolean> {
    const socket = tmuxName(session.sessionId);
    const res = await exec(
      {
        cmd: "tmux",
        args: ["-L", socket, "send-keys", "-t", socket, key],
        env: definedEnv(opts.env),
        purpose: `session: press ${key} in the terminal of ${session.name}`,
        timeoutMs: paneTimeoutMs(limitMs),
      },
      { clock, logger },
    );
    return failure(res) === null && res.ok;
  }

  /** True when the unit reads `stopped` within `limitMs`; checks every `EXIT_POLL_MS`. */
  async function endsWithin(session: SessionRef, limitMs: number): Promise<boolean> {
    const until = clock.now() + limitMs;
    while (clock.now() < until) {
      const read = await runner.status(session, { timeoutMs: until - clock.now() });
      if (read.ok && read.value === "stopped") return true;
      await clock.sleep(Math.min(EXIT_POLL_MS, Math.max(0, until - clock.now())));
    }
    return false;
  }

  /**
   * Presses Ctrl-C twice in the session's pane, round after round, and waits up to
   * `EXIT_WAIT_MS` for the unit to end; true when it did. A pane that cannot be read, or a
   * key that cannot be sent, gets no further keys.
   */
  async function exitCleanly(session: SessionRef): Promise<boolean> {
    const until = clock.now() + EXIT_WAIT_MS;
    const left = () => Math.max(0, until - clock.now());
    if (!(await runner.pane(session, 1, { timeoutMs: Math.max(1, left()) })).ok) return false;
    while (left() > 0) {
      // Every request and pause is cut by the one deadline: the wait never runs past it.
      // A press that tmux refuses may mean the first press already ended the session.
      const first = await pressKey(session, EXIT_KEY, left());
      if (first) await clock.sleep(Math.min(EXIT_KEY_GAP_MS, left()));
      const second = first && left() > 0 && (await pressKey(session, EXIT_KEY, left()));
      if (await endsWithin(session, Math.min(EXIT_ROUND_MS, left()))) return true;
      if (!second) return false;
    }
    return false;
  }

  const remaining = (limit: number | undefined, started: number) =>
    limit === undefined ? undefined : limit - (clock.now() - started);

  const startupOk = (session: SessionRef) =>
    survivesStartup(
      { clock, logger, env: opts.env, status: (ref, o) => runner.status(ref, o) },
      session,
    );

  function effortOpt(target: SessionTarget): { effort?: EffortLevel } {
    const effort = opts.effort?.(target.role, target);
    return effort === undefined ? {} : { effort };
  }

  /**
   * For a spec with a secret: whether its unit is stopped, so that a launch gives the process
   * the secret. Null without a secret. An error when the state cannot be read.
   */
  async function stoppedFor(
    session: SessionRef,
    spec: SessionSpec,
  ): Promise<Result<boolean | null, SessionError>> {
    if (spec.secret === undefined) return ok(null);
    const before = await runner.status(session);
    if (!before.ok)
      return err({
        kind: "resume-failed",
        detail: `the unit status cannot be read, so nothing was launched: ${before.error.detail}`,
      });
    return ok(before.value === "stopped");
  }

  async function readUnitProperties(
    unit: string,
    fields: readonly string[],
    all = false,
  ): Promise<string[]> {
    const read = await exec(
      {
        cmd: "systemctl",
        args: [
          "--user",
          "show",
          ...(all ? ["--all"] : []),
          unit,
          ...fields.flatMap((field) => ["-p", field]),
        ],
        env: definedEnv(opts.env),
        purpose: "session: check the systemd unit properties",
        timeoutMs: 1_000,
      },
      { clock, logger },
    );
    return read.ok && failure(read) === null ? read.value.stdout.trim().split("\n") : [];
  }

  /** The exited unit's name may still be held until systemd collects its transient record. */
  async function waitForUnitUnload(unit: string): Promise<boolean> {
    for (let check = 0; check < SWEEP_CHECKS; check++) {
      const properties = await readUnitProperties(unit, ["LoadState", "ActiveState"]);
      if (properties.includes("LoadState=not-found"))
        return properties.includes("ActiveState=inactive");
      if (!properties.some((property) => /^ActiveState=(inactive|failed)$/.test(property)))
        return false;
      if (check + 1 < SWEEP_CHECKS) await clock.sleep(SWEEP_CHECK_MS);
    }
    return false;
  }

  function retryUnloadedCodexUnit(
    runtime: "claude" | "codex",
    stopped: boolean | null,
    unit: string,
    detail: string | null,
  ): Promise<boolean> | boolean {
    return (
      runtime === "codex" &&
      stopped === true &&
      !!detail?.includes(`Unit ${unit}.service was already loaded or has a fragment file`) &&
      waitForUnitUnload(unit)
    );
  }

  /** The error of a failed resume launch; it says so when the launch started a process anyway. */
  async function resumeFailure(
    detail: string,
    session: SessionRef,
    noUnit: boolean,
  ): Promise<SessionError> {
    const after = noUnit ? await runner.status(session) : null;
    const base: SessionError = { kind: "resume-failed", detail };
    return after?.ok === true && after.value !== "stopped" ? { ...base, secretTaken: true } : base;
  }

  async function makePlan(
    spec: SessionSpec,
    files: {
      sessionId: string;
      platform: string;
      secretPath: string;
      messagePath: string;
      instructionsPath: string;
    },
    runtime: "codex" | "claude",
    resume?: SessionRef,
  ): Promise<Result<LaunchPlan, string>> {
    if (runtime === "claude") {
      return ok(
        claudeLaunch(spec, {
          ...files,
          model: opts.modelFor?.(spec.target) ?? opts.model,
          ...conversationOf(spec, resume),
          ...(opts.limits === undefined ? {} : { limits: opts.limits(spec.target.role) }),
          ...effortOpt(spec.target),
        }),
      );
    }
    if (
      spec.target.role !== "engineer" ||
      spec.target.model === undefined ||
      opts.codexHome === undefined
    )
      return err("Codex Engineer launch is missing its worker configuration");
    const staging = await (opts.prepareCodexGit ?? prepareCodexGit)(
      opts.lockDir,
      files.sessionId,
      spec.cwd,
      sessionBaseEnv(spec.env),
      { clock, logger },
    );
    if (!staging.ok) return staging;
    try {
      return ok(
        codexLaunch(spec, {
          ...files,
          model: spec.target.model,
          roleInstructions: readFileSync(spec.rolePromptFile, "utf8"),
          codexHome: opts.codexHome,
          context: opts.limits?.("engineer")?.codex,
          networkAccess: opts.codexNetworkAccess === true,
          staging: staging.value,
          nativeSessionId: resume?.nativeSessionId,
        }),
      );
    } catch (error) {
      return err(`could not prepare Codex launch: ${errorText(error)}`);
    }
  }

  async function prepareLaunch(
    spec: SessionSpec,
    sessionId: string,
    runtime: "codex" | "claude",
    kind: "start-failed" | "resume-failed",
  ): Promise<Result<void, SessionError>> {
    const template = writeGitTemplate(spec);
    if (template !== null) return err({ kind, detail: template });
    if (runtime === "claude") {
      const prepared = await prepare(spec);
      if (!prepared.ok) return prepared;
    }
    const unusable = await (runtime === "codex" ? checkCodex(spec) : checkClaude(spec, sessionId));
    return unusable === null ? ok(undefined) : err({ kind, detail: unusable });
  }

  async function launch(
    spec: SessionSpec,
    sessionId: string,
    runtime: "codex" | "claude",
    resume?: SessionRef,
  ) {
    const files = {
      sessionId,
      platform,
      secretPath: join(opts.lockDir, `secret-${sessionId}`),
      messagePath: join(opts.lockDir, `message-${sessionId}`),
      instructionsPath: join(opts.lockDir, `instructions-${sessionId}`),
    };
    if (runtime === "codex" && Object.keys(spec.secretEnv ?? {}).length > 0)
      return { unit: unitName(sessionId), failed: "a Codex session cannot take verifier secrets" };
    const planned = await makePlan(spec, files, runtime, resume);
    if (!planned.ok) return { unit: unitName(sessionId), failed: planned.error };
    const plan = planned.value;
    writePlanFiles(plan, opts.lockDir);
    const verb = resume === undefined ? "start" : "resume";
    await capWorkSlice(plan.args);
    const res = await exec(
      {
        cmd: "systemd-run",
        args: plan.args,
        env: plan.env,
        purpose: `session: ${verb} ${sessionName(spec.target)}`,
        timeoutMs: START_TIMEOUT_MS,
      },
      { clock, logger },
    );
    const failed = failure(res);
    // A unit that did not start never read the files; they are not left behind. A started
    // unit removes them itself when it reads them, which it may not have done yet.
    if (failed !== null) removePlanFiles(plan);
    if (failed === null || !res.ok || res.value.timedOut || res.value.stderr.trim() !== "")
      return { unit: plan.unit, failed };
    const journal = await unitJournal(plan.unit);
    return { unit: plan.unit, failed: journal === null ? failed : `${failed}: ${journal}` };
  }

  /** The last lines of a unit's journal, or null when they cannot be read or are empty. */
  async function unitJournal(unit: string): Promise<string | null> {
    const res = await exec(
      {
        cmd: "journalctl",
        args: ["--user", "-u", unit, "-n", String(JOURNAL_LINES), "--no-pager", "-o", "cat"],
        env: definedEnv(opts.env),
        purpose: "session: read unit journal",
        timeoutMs: JOURNAL_TIMEOUT_MS,
      },
      { clock, logger },
    );
    if (!res.ok || res.value.timedOut || res.value.exitCode !== 0) return null;
    const text = res.value.stdout.trim().split("\n").slice(-JOURNAL_LINES).join("\n");
    return text === "" ? null : text;
  }

  /**
   * A start with a caller-chosen id: the session when its unit is already running (a start
   * that was cut off after the launch), an error when that cannot be told, else null.
   */
  async function liveSession(
    spec: SessionSpec,
    runtime: "codex" | "claude",
  ): Promise<Result<SessionRef, SessionError> | null> {
    if (spec.sessionId === undefined) return null;
    const known = {
      sessionId: spec.sessionId,
      name: sessionName(spec.target),
      runtime,
      handle: unitName(spec.sessionId),
    };
    const status = await runner.status(known);
    if (!status.ok)
      return err({ kind: "start-failed", detail: describeSessionError(status.error) });
    return status.value === "running" ? ok({ ...known, alreadyRunning: true }) : null;
  }

  const measureCodex = (session: SessionRef) =>
    opts.codexHome === undefined || session.nativeSessionId === undefined
      ? null
      : measureCodexTranscript(opts.codexHome, session.nativeSessionId);

  const runner: SessionRunner & SegmentReader & TranscriptReader = {
    async once(req) {
      let jsonSchema: unknown;
      try {
        // The runtime cannot resolve the `$schema` reference Zod adds, so it is left out.
        const { $schema: _dialect, ...rest } = z.toJSONSchema(req.schema);
        jsonSchema = rest;
      } catch (e) {
        return onceFailed(`schema: cannot derive a JSON schema: ${errorText(e)}`);
      }
      const trace = onceTrace({
        clock,
        runtime: "claude",
        purpose: ONCE_PURPOSE,
        timeoutMs: req.timeoutMs,
        sweepMs: sweepMs(req.timeoutMs),
        dir: opts.traceDir,
      });
      const cut = commandCut({
        clock,
        logger,
        timeoutMs: req.timeoutMs,
        procDir: opts.procDir,
        kill: opts.killPid,
        onSweep: trace.sample,
      });
      let res: Result<RunOutput, RunError>;
      try {
        res = await exec(
          {
            cmd: "claude",
            args: [
              "--print",
              "--output-format",
              "json",
              "--json-schema",
              JSON.stringify(jsonSchema),
              "--model",
              req.model ?? opts.model,
              "--no-session-persistence",
              ...(req.noTools === true
                ? ["--tools", "", "--setting-sources", ""]
                : ["--tools", ...(req.noBash === true ? [] : ["Bash"]), "Read"]),
              "--disable-slash-commands",
              "--strict-mcp-config",
            ],
            env: { ...sessionBaseEnv(opts.env), ...req.env },
            cwd: req.cwd,
            stdin: req.prompt,
            purpose: ONCE_PURPOSE,
            timeoutMs: req.timeoutMs,
          },
          { clock, logger, onSpawn: cut.onSpawn },
        );
      } catch (e) {
        // The call threw, also before its promise: the sweeps stop, its trace is kept, and the
        // error goes on as before.
        cut.stop();
        trace.fail({ outcome: "error", pid: null, stdoutBytes: 0, stderrBytes: 0 });
        throw e;
      }
      cut.stop();
      const result = onceResult(res, req.schema);
      if (!result.ok) trace.fail(onceEnd(res));
      return result;
    },

    async start(spec) {
      const runtime =
        spec.target.role === "engineer" && spec.target.launch?.runner === "codex"
          ? "codex"
          : "claude";
      const sessionId = spec.sessionId ?? newId();
      const live = await liveSession(spec, runtime);
      if (live !== null) return live;
      const prepared = await prepareLaunch(spec, sessionId, runtime, "start-failed");
      if (!prepared.ok) return prepared;
      const refused = spec.beforeLaunch?.(sessionId) ?? null;
      if (refused !== null) return err({ kind: "start-failed", detail: refused });
      const { unit, failed } = await launch(spec, sessionId, runtime);
      if (failed !== null) return err({ kind: "start-failed", detail: failed });
      const ref = { sessionId, name: sessionName(spec.target), runtime, handle: unit };
      if (!(await startupOk(ref))) {
        // The unit ended, so nothing will read the files it did not get to.
        removeLaunchFiles(opts.lockDir, sessionId);
        return err({ kind: "start-failed", detail: ENDED_AT_ONCE });
      }
      return ok(ref);
    },

    async stop(session, report) {
      // The session's processes are listed before the stop, and checked again after it.
      const scan = () =>
        sessionPids({ procDir: opts.procDir }, session.sessionId, unitName(session.sessionId));
      const before = scan();
      if (!before.ok) return err({ kind: "stop-failed", detail: before.error });
      // Kills what the ended unit left, the processes seen before the stop included.
      const afterStop = async (
        outcome: StopOutcome,
        clean: "exit" | "term",
      ): Promise<Result<StopOutcome, SessionError>> => {
        const gone = await killSession(() => {
          const now = scan();
          return now.ok ? ok([...new Set([...now.value, ...alive(before.value)])]) : now;
        }, clock);
        if (!gone.ok) return err({ kind: "stop-failed", detail: gone.error.detail });
        if (gone.value > 0) report?.({ path: "kill", survivors: gone.value });
        else if (outcome === "stopped") report?.({ path: clean });
        return ok(outcome);
      };
      // The clean exit comes first: claude removes its Remote Control entry only when it ends
      // by itself. A pane that cannot be read goes straight to the stop.
      if (await exitCleanly(session)) {
        removeLaunchFiles(opts.lockDir, session.sessionId);
        return afterStop("stopped", "exit");
      }
      const res = await exec(
        {
          cmd: "systemctl",
          args: ["--user", "stop", unitName(session.sessionId)],
          env: definedEnv(opts.env),
          purpose: `session: stop ${session.name}`,
          timeoutMs: STOP_TIMEOUT_MS,
        },
        { clock, logger },
      );
      const failed = failure(res);
      // A unit that is stopped, or confirmed ended, reads no more files, so the ones it did
      // not read go. While the unit may still be live they stay: its loader may yet read them.
      if (failed === null) {
        removeLaunchFiles(opts.lockDir, session.sessionId);
        return afterStop("stopped", "term");
      }
      // A unit that has already ended cannot be stopped (systemctl exits 5): it ended by itself.
      const now = await runner.status(session);
      if (!(now.ok && now.value === "stopped")) return err({ kind: "stop-failed", detail: failed });
      removeLaunchFiles(opts.lockDir, session.sessionId);
      return afterStop("already-ended", "term"); // kills what that unit left
    },

    async sweep(session) {
      const now = await runner.status(session);
      if (!now.ok) return err({ kind: "sweep-failed", detail: now.error.detail });
      // Only a unit proved ended is swept; `no-pane` and `running` go to `stop`.
      if (now.value !== "stopped") return ok(0);
      const scan = () =>
        sessionPids({ procDir: opts.procDir }, session.sessionId, unitName(session.sessionId));
      return killSession(scan, clock);
    },

    async resume(session, spec) {
      const runtime = session.runtime === "codex" ? "codex" : "claude";
      const refused = resumeRefusal(runtime, session, spec, opts.env);
      if (refused !== null) return err(refused);
      const prepared = await prepareLaunch(spec, session.sessionId, runtime, "resume-failed");
      if (!prepared.ok) return prepared;
      const noUnit = await stoppedFor(session, spec);
      if (!noUnit.ok) return noUnit;
      let { unit, failed } = await launch(spec, session.sessionId, runtime, session);
      if (await retryUnloadedCodexUnit(runtime, noUnit.value, unit, failed)) {
        ({ unit, failed } = await launch(spec, session.sessionId, runtime, session));
      }
      if (failed !== null) return err(await resumeFailure(failed, session, noUnit.value === true));
      if (!(await startupOk({ ...session, handle: unit }))) {
        removeLaunchFiles(opts.lockDir, session.sessionId);
        return err({ kind: "resume-failed", detail: ENDED_AT_ONCE });
      }
      return ok(undefined);
    },

    probeLive: async (session, limit) => {
      if (
        session.startedAtMs === undefined ||
        !Number.isFinite(session.startedAtMs) ||
        session.startedAtMs < 0 ||
        !Number.isFinite(limit.timeoutMs) ||
        limit.timeoutMs <= 0
      )
        return err({ kind: "status-failed", detail: "missing strict attempt identity" });
      if (!opts.probeCurrent?.(session))
        return err({ kind: "status-failed", detail: "strict attempt is not current" });
      if (session.runtime === "codex" && session.nativeSessionId === undefined)
        return err({
          kind: "status-failed",
          detail: "Codex session has no recorded native session ID",
        });
      const result = await probeLinuxSession(session, opts, limit);
      return opts.probeCurrent(session)
        ? result
        : err({ kind: "status-failed", detail: "strict attempt changed during observation" });
    },

    async status(session, statusOpts) {
      const started = clock.now();
      const res = await exec(
        {
          cmd: "systemctl",
          args: ["--user", "is-active", unitName(session.sessionId)],
          env: definedEnv(opts.env),
          purpose: `session: status ${session.name}`,
          timeoutMs: Math.max(1, Math.min(STATUS_TIMEOUT_MS, statusOpts?.timeoutMs ?? Infinity)),
        },
        runDeps(statusOpts?.signal),
      );
      // is-active exits non-zero for any state but active, so only a failed start counts.
      if (!res.ok) return err({ kind: "status-failed", detail: describeRunError(res.error) });
      if (res.value.timedOut) return err({ kind: "status-failed", detail: "timed out" });
      // Only a state that proves the end is "stopped"; an unknown state keeps the session running.
      const state = res.value.stdout.trim();
      const ended = ENDED_STATES.has(state) || (state === "" && NO_UNIT.test(res.value.stderr));
      if (ended) return ok("stopped");
      if (state !== "active") return ok("running");
      return ok(
        (await tmuxMissing(session, remaining(statusOpts?.timeoutMs, started), statusOpts?.signal))
          ? "no-pane"
          : "running",
      );
    },

    async loadedUnits() {
      // The list asks the same user bus as the launch, so it gets the same run directory.
      const env = definedEnv(opts.env);
      addRunDir(env, opts.runDirHelpers);
      const res = await exec(
        {
          cmd: "systemctl",
          args: [
            "--user",
            "list-units",
            "--all",
            "--plain",
            "--no-legend",
            "--no-pager",
            "devd-session-*.service",
          ],
          env,
          purpose: "session: list the loaded session units",
          timeoutMs: STOP_TIMEOUT_MS,
        },
        { clock, logger },
      );
      const failed = failure(res);
      // A host with no user bus (a bare container, a user namespace) can have no session unit.
      if (failed !== null && NO_USER_BUS.test(failed)) return ok([]);
      if (failed !== null || !res.ok) return err({ kind: "list-failed", detail: failed ?? "" });
      const prefix = unitName("");
      return ok(
        res.value.stdout
          .split("\n")
          .map((l) => l.trim().split(/\s+/)[0] ?? "")
          .filter((n) => n.startsWith(prefix) && n.endsWith(".service"))
          .map((n) => n.slice(prefix.length, -".service".length))
          .filter((id) => id.length > 0),
      );
    },

    async attemptUnitAbsent(sessionId) {
      const properties = await readUnitProperties(
        unitName(sessionId),
        ["LoadState", "ActiveState", "Job"],
        true,
      );
      return (
        properties.includes("LoadState=not-found") &&
        properties.includes("ActiveState=inactive") &&
        (properties.includes("Job=") || properties.includes("Job=0"))
      );
    },

    async machineSessions() {
      const found = await scanLiveSessions({
        clock,
        logger,
        env: opts.env,
        exec: opts.exec,
        procDir: opts.procDir,
      });
      return found.ok ? found : err({ kind: "list-failed", detail: found.error });
    },

    async outsideWork(sessionIds) {
      const found = await scanOutside(
        {
          clock,
          logger,
          env: opts.env,
          exec: opts.exec,
          procDir: opts.procDir,
          loadavgPath: opts.loadavgPath,
        },
        sessionIds,
      );
      return found.ok ? found : err({ kind: "list-failed", detail: found.error });
    },

    async detach(argv) {
      // Only the allowlisted variables, by name: the unit stores what it is given.
      const env = detachedEnv(opts.env, opts.runDirHelpers);
      const stash = stashSecret(opts.env, opts.lockDir);
      if (!stash.ok) return err({ kind: "detach-failed", detail: stash.error });
      const secretPath = stash.value;
      const args = [
        "--user",
        "--unit",
        `devd-detached-${newId()}`,
        "--description",
        `devd ${argv.join(" ")}`,
        "--collect",
        "--quiet",
        ...memoryArgs("job", platform),
        "--working-directory",
        env.HOME ?? "/",
        ...Object.keys(env).flatMap((name) => ["--setenv", name]),
        "--",
        ...unitCommand([
          ...(secretPath === null ? [] : secretLoader(secretPath)),
          "env",
          ...[...CREDENTIAL_VARIABLES, ...VERIFIER_STAGING_VARIABLES].flatMap((name) => [
            "-u",
            name,
          ]),
          "devd",
          ...argv,
        ]),
      ];
      await capWorkSlice(args);
      const res = await exec(
        {
          cmd: "systemd-run",
          args,
          env,
          purpose: `session: detach devd ${argv[0] ?? ""}`,
          timeoutMs: DETACH_TIMEOUT_MS,
        },
        { clock, logger },
      );
      const failed = failure(res);
      // A unit that did not start never read the file.
      if (failed !== null && secretPath !== null) rmSync(secretPath, { force: true });
      return failed === null ? ok(undefined) : err({ kind: "detach-failed", detail: failed });
    },

    async measureTranscript(session, state) {
      const start = startTime(clock);
      let read: { files: number; bytes: number } | null = null;
      try {
        if ((session.launchRunner ?? session.runtime) === "codex") return ok(measureCodex(session));
        const paths = conversationFiles(
          claudeProjectsDir(opts.env),
          session.sessionId,
          session.conversationId,
        );
        if (paths.length === 0) return ok(null);
        const tail = measureTail(paths, state ?? NO_TRANSCRIPT);
        if (tail.kind === "changed")
          return err({
            kind: "usage-failed",
            detail: `the transcript changed during the read: ${tail.detail}`,
          });
        read = { files: paths.length, bytes: tail.measure.bytesRead };
        const { usage, buckets, messages, stage } = tail.measure;
        return ok({ usage, buckets, messages, stage });
      } catch (e) {
        return err({ kind: "usage-failed", detail: e instanceof Error ? e.message : String(e) });
      } finally {
        logMeasure(clock, logger, session.name, start, read);
      }
    },

    async usage(session) {
      try {
        if ((session.launchRunner ?? session.runtime) === "codex")
          return ok(measureCodex(session)?.usage ?? null);
        const files = readSessionTranscript(
          claudeProjectsDir(opts.env),
          session.sessionId,
          undefined,
          session.conversationId,
        );
        return ok(files === null ? null : transcriptUsage(files));
      } catch (e) {
        return err({ kind: "usage-failed", detail: e instanceof Error ? e.message : String(e) });
      }
    },

    segmentSettings(target) {
      return {
        model: opts.modelFor?.(target) ?? opts.model,
        effort: opts.effort?.(target.role, target) ?? null,
      };
    },

    async messages(session) {
      try {
        if ((session.launchRunner ?? session.runtime) === "codex")
          return ok(measureCodex(session)?.messages ?? null);
        const files = readSessionTranscript(
          claudeProjectsDir(opts.env),
          session.sessionId,
          undefined,
          session.conversationId,
        );
        return ok(files === null ? null : timedMessages(files));
      } catch (e) {
        return err({ kind: "usage-failed", detail: e instanceof Error ? e.message : String(e) });
      }
    },

    async buckets(session) {
      if ((session.launchRunner ?? session.runtime) === "codex") return ok(null);
      try {
        const files = readSessionTranscript(
          claudeProjectsDir(opts.env),
          session.sessionId,
          undefined,
          session.conversationId,
        );
        return ok(files === null ? null : bucketsOfFiles(files).buckets);
      } catch (e) {
        return err({ kind: "usage-failed", detail: e instanceof Error ? e.message : String(e) });
      }
    },

    async pane(session, lines, paneOpts) {
      const socket = `devd-${session.sessionId}`;
      const res = await exec(
        {
          cmd: "tmux",
          args: [
            "-L",
            socket,
            "capture-pane",
            ...(paneOpts?.styled === true ? ["-e"] : []),
            "-p",
            "-J",
            "-t",
            socket,
            "-S",
            `-${lines}`,
          ],
          env: definedEnv(opts.env),
          purpose: `session: read the terminal of ${session.name}`,
          timeoutMs: paneTimeoutMs(paneOpts?.timeoutMs),
        },
        { clock, logger },
      );
      const failed = failure(res);
      if (failed !== null || !res.ok) {
        const detail = failed ?? "tmux did not run";
        return err(
          NO_PANE.test(detail)
            ? { kind: "pane-failed", detail, gone: true }
            : { kind: "pane-failed", detail },
        );
      }
      return ok(res.value.stdout);
    },

    async endedPane(session, lines, readOpts) {
      const socket = `devd-${session.sessionId}`;
      const tmux = async (what: string, args: string[]) => {
        const res = await exec(
          {
            cmd: "tmux",
            args: ["-L", socket, ...args],
            env: definedEnv(opts.env),
            purpose: `session: ${what} of ${session.name}`,
            timeoutMs: paneTimeoutMs(readOpts?.timeoutMs),
          },
          { clock, logger },
        );
        const failed = failure(res);
        return failed !== null || !res.ok ? { error: failed ?? "tmux did not run" } : res.value;
      };
      const shown = await tmux("read the pane end", [
        "display-message",
        "-p",
        "-t",
        socket,
        PANE_END_FORMAT,
      ]);
      if ("error" in shown) return err({ kind: "pane-failed", detail: shown.error });
      const end = parsePaneEnd(shown.stdout);
      if (end === null)
        return err({ kind: "pane-failed", detail: "tmux: the pane reading is not numbers" });
      const { dead, code } = end;
      if (end.rows === 0) return ok({ lines: [], dead, code });
      const args = ["capture-pane", "-p", "-J", "-t", socket];
      const grabbed = await tmux("read the terminal", [
        ...args,
        ...["-S", `-${end.history}`, "-E", `${end.rows - 1}`],
      ]);
      if ("error" in grabbed) {
        const detail = grabbed.error;
        return err(
          NO_PANE.test(detail)
            ? { kind: "pane-failed", detail, gone: true }
            : { kind: "pane-failed", detail },
        );
      }
      return ok({ lines: endedLines(grabbed.stdout, dead, lines), dead, code });
    },

    async sendKeys(session, keys) {
      const socket = `devd-${session.sessionId}`;
      const send = typeof keys === "string" ? [keys] : ["-l", "--", keys.text];
      const res = await exec(
        {
          cmd: "tmux",
          args: ["-L", socket, "send-keys", "-t", socket, ...send],
          env: definedEnv(opts.env),
          purpose: `session: type into the terminal of ${session.name}`,
          timeoutMs: PANE_TIMEOUT_MS,
        },
        { clock, logger },
      );
      const failed = failure(res);
      if (failed !== null || !res.ok)
        return err({ kind: "keys-failed", detail: failed ?? "tmux did not run" });
      return ok(undefined);
    },

    // It reads a file and starts no child process, so a timeout has nothing to end.
    async idle(session) {
      try {
        let path: string | null;
        if ((session.launchRunner ?? session.runtime) === "codex") {
          if (opts.codexHome === undefined || session.nativeSessionId === undefined)
            return ok(null);
          path = findCodexTranscript(opts.codexHome, session.nativeSessionId);
        } else {
          path = findTranscript(
            claudeProjectsDir(opts.env),
            session.conversationId ?? session.sessionId,
          );
        }
        if (path === null) return ok(null);
        return ok(Math.max(0, Math.floor((clock.now() - statSync(path).mtimeMs) / 1000)));
      } catch (e) {
        return err({ kind: "idle-failed", detail: e instanceof Error ? e.message : String(e) });
      }
    },

    async activity(session, activityOpts) {
      const started = clock.now();
      const idleFailed = (detail: string) => err<SessionError>({ kind: "idle-failed", detail });
      const tmux = tmuxName(session.sessionId);
      const env = definedEnv(opts.env);
      const shown = await exec(
        {
          cmd: "tmux",
          args: ["-L", tmux, "display-message", "-p", "-t", tmux, PANE_FORMAT],
          env,
          purpose: `session: read pane of ${session.name}`,
          timeoutMs: paneTimeoutMs(activityOpts?.timeoutMs),
        },
        { clock, logger },
      );
      const failed = failure(shown);
      if (failed !== null || !shown.ok) return idleFailed(`tmux: ${failed ?? "no answer"}`);
      const pane = parsePane(shown.value.stdout);
      if (pane === null) return idleFailed("tmux: the pane reading is not two numbers");
      const quiet_s = Math.max(0, Math.floor(clock.now() / 1000) - pane.activityS);
      // The process list gets only what the pane read left of the caller's limit.
      const left = remaining(activityOpts?.timeoutMs, started);
      if (left !== undefined && left <= 0) return ok({ quiet_s, tool_running: null });
      const procs = await exec(
        {
          cmd: "ps",
          args: PS_ARGS,
          env,
          purpose: `session: read processes of ${session.name}`,
          timeoutMs: paneTimeoutMs(left),
        },
        { clock, logger },
      );
      // A truncated list may omit the tool, so it is no reading.
      const tool_running =
        failure(procs) === null && procs.ok && !procs.value.truncated
          ? toolRunning(procs.value.stdout, pane.panePid, processRunner(session))
          : null;
      return ok({ quiet_s, tool_running });
    },
  };
  return runner;
}

export const claudeRunner: SessionRunnerFactory = (deps) => createClaudeRunner(deps);

/** The state of a session no measure has stored yet: every file is read from its start. */
const NO_TRANSCRIPT = { revision: 0, files: [], entries: [] };

/** The clock's time, or null when it cannot be read: the caller then logs nothing. */
function startTime(clock: Pick<Clock, "now">): number | null {
  try {
    return clock.now();
  } catch {
    return null;
  }
}

/**
 * Logs one transcript measure: the files it read and the bytes it read from them, which are
 * only the bytes after each file's stored offset. A clock or log that fails never changes the
 * measure.
 */
function logMeasure(
  clock: Pick<Clock, "now">,
  logger: Logger,
  session: string,
  start: number | null,
  read: { readonly files: number; readonly bytes: number } | null,
): void {
  if (start === null || read === null) return;
  try {
    logger.log({
      kind: "transcript_measure",
      session,
      files: read.files,
      bytes_read: read.bytes,
      duration_ms: Math.max(0, clock.now() - start),
    });
  } catch {
    // Nothing else can take the record.
  }
}
