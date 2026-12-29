import fs from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { ZodType } from "zod";
import type { Clock } from "../core/clock.ts";
import {
  devdHome,
  type EffortLevel,
  type EngineerRuntime,
  type LaunchLimits,
  type VerifierStaging,
} from "../core/config.ts";
import type { Logger } from "../core/log.ts";
import { assertNever, err, ok, type Result } from "../core/result.ts";
import type {
  SegmentMessage,
  SessionBuckets,
  SessionUsage,
  TranscriptStage,
  TranscriptState,
} from "../core/store.ts";
import { SCAN_LATE_REASON, type SessionScan, scanEach } from "./scan-deadline.ts";

export type EngineerLaunch = { readonly runner: EngineerRuntime; readonly provider: string };

/** What a session works on: the EM works on everything, a TL on a project, an Engineer on a card. */
export type SessionTarget =
  | { readonly role: "em" }
  | { readonly role: "operator" }
  | {
      readonly role: "retro";
      /** The period of the run: a date such as `2026-12-08`, or an ISO week such as `2026-W50`. */
      readonly period: string;
      /** The model of the run; the caller took it from `models.retro` or the step-up list. */
      readonly model?: string;
    }
  | { readonly role: "tl"; readonly project: string }
  | { readonly role: "planner"; readonly project: string; readonly topic: string }
  | {
      readonly role: "engineer";
      readonly card: string;
      /** Tools the spawn added to the role's own; checked against the config at spawn. */
      readonly extraTools?: readonly string[];
      /** The model the spawn chose; unset: the model of the card's class. */
      readonly model?: string;
      readonly launch?: EngineerLaunch;
      /** Start the Tester: the prompt file is `tester.md`, not `engineer.md`. */
      readonly tester?: boolean;
      /** Start the verifier of a landed card: the prompt file is `verifier.md`. */
      readonly verifier?: boolean;
    };

/** The tools and the model chosen for an Engineer; an unset field: none chosen. */
export type LaunchChoice = {
  readonly extraTools?: readonly string[];
  readonly model?: string;
  /** The runner and provider the chosen model's alias names; a resume must keep its runner. */
  readonly launch?: EngineerLaunch;
};

/** An MCP server entry, in the shape of Claude Code's `mcpServers` config. */
type McpServer = Readonly<Record<string, unknown>>;

/** Everything a runner needs to start one role session. */
export type SessionSpec = {
  readonly target: SessionTarget;
  /** The session's working directory: the card's worktree for an Engineer. */
  readonly cwd: string;
  /**
   * Every worktree of an Engineer whose card changes several repos, `cwd` first. Unset or one
   * path: the card has one repo and `cwd` is the only root.
   */
  readonly worktrees?: readonly string[] | undefined;
  /**
   * The project's `engineer_writable` paths. Only the macOS launch of a sandboxed Engineer
   * reads them, to allow the writes.
   */
  readonly extraWritable?: readonly string[] | undefined;
  /** The role prompt, appended to the runtime's system prompt. */
  readonly rolePromptFile: string;
  readonly firstMessage: string;
  /** A remote resume only: the card text the worker saves before it resumes. */
  readonly cardText?: {
    readonly connection: string;
    readonly title: string;
    readonly description: string;
  };
  /** A remote resume only: the card is reopened, so the worker makes a missing branch at the tip. */
  readonly reopened?: boolean;
  /**
   * A remote resume only: the tools and the model the resume chose, merged with the stored
   * ones. The worker stores them and launches with them. Unset: the worker's row decides.
   */
  readonly choice?: LaunchChoice;
  /**
   * The id to start the session under. A start with an id whose session is already running
   * returns that session and launches nothing. Unset: the runner makes an id.
   */
  readonly sessionId?: string | undefined;
  /**
   * A resume only: start a new Claude conversation under this id, in the same unit and
   * worktree, instead of continuing the stored one.
   */
  readonly newConversationId?: string | undefined;
  /** With `newConversationId`: the stored conversation file is gone, which the first message says. */
  readonly conversationGone?: boolean | undefined;
  /**
   * Called with the session id after the runner chose it and before it launches anything, so
   * the caller can store the session's row before the session's first command can run. A
   * returned text refuses the start with that text; nothing was launched.
   */
  readonly beforeLaunch?: ((sessionId: string) => string | null) | undefined;
  /**
   * The session's own secret. The runner puts it in the session's process env as
   * `DEVD_SESSION_SECRET` and nowhere else: not in a unit's env, not in a log.
   */
  readonly secret?: string | undefined;
  /** An Engineer's `DEVD_PORT_BASE`: the first port of its range of 100 ports. */
  readonly portBase?: number | undefined;
  /**
   * Set when the devd home is not the user's default home: a proof run. The session's
   * remote-control name gets a `test-` prefix and a Linux unit stops after an hour.
   */
  readonly testSession?: true;
  /** The caller's environment. The runner removes credentials and adds the DEVD_* variables. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Machine-local staging tool settings for the session's project. */
  readonly verifierStaging?: VerifierStaging | undefined;
  /** The project's `verifier_env`: set in a verifier session only. */
  readonly verifierEnv?: Readonly<Record<string, string>> | undefined;
  /**
   * The project's own tracker key, by its `api_key_env` name: set in that project's verifier
   * session only, as a variable of the launch process. It is never written to a file.
   */
  readonly trackerKey?: Readonly<Record<string, string>> | undefined;
  /**
   * Secret values for a verifier, by variable name. They never go in the unit environment or on
   * a command line: the launch writes them to a 0600 file that the unit reads and removes.
   */
  readonly secretEnv?: Readonly<Record<string, string>> | undefined;
  readonly tools: {
    readonly mcpServers: Readonly<Record<string, McpServer>>;
    readonly allowedTools: readonly string[];
  };
};

/** A started session. `handle` is the runner's own reference (a systemd unit for Claude). */
export type SessionRef = {
  readonly sessionId: string;
  /** The Claude conversation the session runs when it is not `sessionId`: its transcript and `--resume` id. */
  readonly conversationId?: string;
  readonly nativeSessionId?: string;
  readonly launchRunner?: EngineerRuntime;
  readonly name: string;
  readonly runtime: string;
  readonly handle: string;
  /** Set by `start` when the session's id was already running and nothing was launched. */
  readonly alreadyRunning?: true;
  /** When the row's current run began (`resumed_at ?? started_at`, epoch ms); the start grace of `status` counts from it. */
  readonly startedAtMs?: number;
  /** Existing per-run secret hash, used only as non-secret attempt identity evidence. */
  readonly attemptHash?: string;
};

/** `no-pane`: the unit is active past its start grace and its tmux session is gone, so the process is dead. */
export type SessionStatus = "running" | "stopped" | "no-pane";

/**
 * What the machine shows about a running session, with no help from a hook. `quiet_s` is
 * whole seconds since the session's tmux pane last showed output. `tool_running` is true
 * while a tool the CLI started is still running (a Bash call, a foreground job), false when
 * only the CLI and its long-lived helpers (MCP servers) run, and null when the machine's
 * process list could not be read.
 */
export type PaneReading = {
  readonly quiet_s: number;
  readonly tool_running: boolean | null;
};

/**
 * The reads a scan makes of one session, in their order: status, then activity, idle and pane.
 * A read after the first one that failed, or after a status other than `running`, is absent.
 */
export type ScanReads = {
  readonly sessionId: string;
  readonly status: Result<SessionStatus, SessionError>;
  readonly activity?: Result<PaneReading, SessionError>;
  readonly idle?: Result<number | null, SessionError>;
  readonly pane?: Result<string, SessionError>;
};

/** The last output lines of an ended pane, and how its process ended; see `SessionRunner.endedPane`. */
export type EndedPane = {
  readonly lines: readonly string[];
  readonly dead: boolean;
  /** The exit status of the process; null when it died by a signal or tmux did not keep it. */
  readonly code: number | null;
};

/** What `stop` did: ended the process, or found it had already ended by itself. */
export type StopOutcome = "stopped" | "already-ended";

/**
 * How a stop ended the unit: `exit` after the exit command, `term` after `systemctl stop`,
 * `kill` when processes needed SIGKILL (`survivors` counts them).
 */
export type StopPath = {
  readonly path: "exit" | "term" | "kill";
  readonly survivors?: number | undefined;
};

export type SessionError =
  | { readonly kind: "sandbox-missing"; readonly detail: string }
  | { readonly kind: "trust-failed"; readonly detail: string }
  | { readonly kind: "start-failed"; readonly detail: string }
  | {
      readonly kind: "status-failed";
      readonly detail: string;
      /** True when the machine's worker answered that it does not know the session. */
      readonly unknown?: true;
    }
  | { readonly kind: "stop-failed"; readonly detail: string }
  | { readonly kind: "sweep-failed"; readonly detail: string }
  | {
      readonly kind: "resume-failed";
      readonly detail: string;
      /** True when the resume would continue a Claude conversation whose transcript file is gone; nothing started. */
      readonly conversationGone?: true;
      /** The hash of the secret a process got when it started before the resume failed. */
      readonly liveSecretHash?: string;
      /** True when this launch started a process, so it holds the secret of the spec. */
      readonly secretTaken?: true;
    }
  | {
      readonly kind: "usage-failed";
      readonly detail: string;
      /** True when the machine's worker answered and the read of this one session failed. */
      readonly answered?: true;
    }
  | { readonly kind: "idle-failed"; readonly detail: string }
  | {
      readonly kind: "pane-failed";
      readonly detail: string;
      /** True when the failure is that the session has no terminal to read. */
      readonly gone?: true;
    }
  | { readonly kind: "keys-failed"; readonly detail: string }
  | { readonly kind: "detach-failed"; readonly detail: string }
  | { readonly kind: "list-failed"; readonly detail: string }
  | { readonly kind: "once-failed"; readonly detail: string }
  /**
   * The machine's devd is too old to answer a scan, so nothing was read: the sessions are
   * not unreachable, only not read this pass.
   */
  | { readonly kind: "worker-too-old"; readonly detail: string };

/** A session found on the machine itself, whether or not any row names it. */
export type MachineSession = {
  readonly sessionId: string;
  /** Its role name when the machine shows one; null otherwise. */
  readonly name: string | null;
};

/** Work on the machine that no listed session owns, and how loaded the machine is. */
export type OutsideWork = {
  /** `claude` and `codex` processes that belong to none of the listed sessions. */
  readonly foreign: { readonly pid: number; readonly command: string }[];
  /** The 1-minute load average. */
  readonly load1: number;
  readonly cores: number;
};

export function describeSessionError(error: SessionError): string {
  switch (error.kind) {
    case "sandbox-missing":
      return `refused: this machine lacks the Bash sandbox settings an Engineer needs: ${error.detail}`;
    case "trust-failed":
      return `could not mark the worktree as trusted: ${error.detail}`;
    case "start-failed":
      return `the session did not start: ${error.detail}`;
    case "status-failed":
      return `could not read the session status: ${error.detail}`;
    case "stop-failed":
      return `the session did not stop: ${error.detail}`;
    case "resume-failed":
      return `the session did not resume: ${error.detail}`;
    case "usage-failed":
      return `could not read the session's usage: ${error.detail}`;
    case "idle-failed":
      return `could not read how long the session has been quiet: ${error.detail}`;
    case "pane-failed":
      return `could not read the session's terminal: ${error.detail}`;
    case "keys-failed":
      return `could not type into the session's terminal: ${error.detail}`;
    case "detach-failed":
      return `could not start the devd command outside the session: ${error.detail}`;
    case "list-failed":
      return `could not list the sessions the machine runs: ${error.detail}`;
    case "sweep-failed":
      return `could not clear the processes the unit left: ${error.detail}`;
    case "once-failed":
      return `the one-shot call failed: ${error.detail}`;
    case "worker-too-old":
      return `not read this pass: ${error.detail}`;
    default:
      return assertNever(error);
  }
}

/**
 * Starts and controls role sessions. Callers never start a session another way, so a
 * second runtime only needs a second implementation.
 */
/**
 * What a resume reports. A runner on another machine sets `secretHash`: the hash of the secret
 * the session got there, which the raw secret never leaves. `alreadyRunning` is set when the
 * session ran there before the call, so the call resumed nothing.
 */
// biome-ignore lint/suspicious/noConfusingVoidType: a runner that reports nothing returns ok(undefined) or ok().
type ResumeDone = void | { readonly secretHash?: string; readonly alreadyRunning?: boolean };

export interface SessionRunner {
  /** Strict positive evidence for this exact attempt; absence never falls back to status. */
  probeLive?(
    session: SessionRef,
    opts: { readonly timeoutMs: number; readonly signal?: AbortSignal },
  ): Promise<Result<boolean, SessionError>>;
  start(spec: SessionSpec): Promise<Result<SessionRef, SessionError>>;
  /**
   * Ends the session's process. A process that had already ended is not an error: it is
   * `already-ended`, so the caller does not record an exit devd did not cause as its own.
   */
  stop(
    session: SessionRef,
    report?: (path: StopPath) => void,
  ): Promise<Result<StopOutcome, SessionError>>;
  /**
   * Kills the processes of the session that outlive its unit and returns how many it killed.
   * It kills nothing while the unit runs, and nothing when no session process is left.
   * A runner without it has nothing to sweep.
   */
  sweep?(session: SessionRef): Promise<Result<number, SessionError>>;
  /**
   * Continues a stopped session's conversation under the same session id. `spec` is how
   * the session started, with `firstMessage` the message the resumed session gets.
   */
  resume(session: SessionRef, spec: SessionSpec): Promise<Result<ResumeDone, SessionError>>;
  /**
   * Whether the session's process runs. With `timeoutMs`, the check is killed and reaped
   * when it has not answered by then. `signal` asks it to stop early; the caller then waits
   * for the call to end, so the call must settle once the signal aborts.
   */
  status(
    session: SessionRef,
    opts?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
  ): Promise<Result<SessionStatus, SessionError>>;
  /** The main conversation's usage so far, or null when the session has no transcript yet. */
  /** `timeoutMs` ends the read, and a remote read kills its ssh child, at that time. */
  usage(
    session: SessionRef,
    opts?: { readonly timeoutMs?: number },
  ): Promise<Result<SessionUsage | null, SessionError>>;
  /** The main conversation's token buckets so far, or null when the session has no transcript yet. */
  buckets(
    session: SessionRef,
    opts?: { readonly timeoutMs?: number },
  ): Promise<Result<SessionBuckets | null, SessionError>>;
  /**
   * Whole seconds since the session's transcript was last written, by the runner's clock;
   * null when the session has no transcript yet. A read that starts a child process ends it
   * within `timeoutMs` when given.
   */
  idle(
    session: SessionRef,
    opts?: { readonly timeoutMs?: number },
  ): Promise<Result<number | null, SessionError>>;
  /**
   * The last `lines` lines of the session's terminal, as text. Read-only: it sends no keys.
   * An error when the terminal cannot be read, for example when no pane is live. With
   * `styled: true` the text keeps its SGR codes; without `opts` it is plain text. With
   * `timeoutMs` the read ends within that time, never later than its own default.
   */
  pane(
    session: SessionRef,
    lines: number,
    opts?: { readonly styled?: boolean; readonly timeoutMs?: number },
  ): Promise<Result<string, SessionError>>;
  /**
   * The last `lines` output lines of the session's pane and how its process ended. Unlike
   * `pane`, it cuts the blank screen rows below the output, and the notice tmux adds to a
   * dead pane, from the cursor row; blank output lines stay. A runner without it reports nothing.
   */
  endedPane?(
    session: SessionRef,
    lines: number,
    opts?: { readonly timeoutMs?: number },
  ): Promise<Result<EndedPane, SessionError>>;
  /**
   * Types into the session's terminal: `text` literally, or the Enter, Escape, Down or Up key. The caller
   * checks that `text` is typable (see `typableText`). An error when the keys cannot be sent.
   */
  sendKeys(
    session: SessionRef,
    keys: { readonly text: string } | "Enter" | "Escape" | "Down" | "Up",
  ): Promise<Result<void, SessionError>>;

  /**
   * The session's pane and process readings (see `PaneReading`). An error when the pane
   * cannot be read; a process list that cannot be read is `tool_running: null`, not an error.
   * With `timeoutMs` the read ends within that time, never later than its own default.
   */
  activity(
    session: SessionRef,
    opts?: { readonly timeoutMs?: number },
  ): Promise<Result<PaneReading, SessionError>>;
  /**
   * The scan's reads (see `ScanReads`) of each of `sessions`, in the same order, with `lines`
   * lines of each pane. One session's failed read stops only that session's reads. An error
   * means the call failed as a whole and no session has a read. A runner on another machine
   * makes it one call, so a scan costs one round trip per machine and not four per session.
   * A runner without it reads in this process (see `scanReads`).
   */
  scan?(sessions: readonly SessionRef[], lines: number): Promise<Result<ScanReads[], SessionError>>;
  /**
   * Every session this machine runs, found on the machine itself and not from any row: on
   * every terminal host the runtime uses, and every process that carries a session id. An
   * error when any of it cannot be read, so the list is never shorter than the truth.
   */
  machineSessions(): Promise<Result<MachineSession[], SessionError>>;
  /**
   * `machineSessions` for a clean-up that deletes work: a process list that the run cut short
   * is an error, as it may omit a session. A runner without it has no such cut.
   */
  machineSessionsStrict?(): Promise<Result<MachineSession[], SessionError>>;
  /**
   * The ids of the session units this machine has loaded, active or not, read from the init
   * system and not from any row. An error when the list cannot be read. A runner without a
   * unit list leaves it out.
   */
  loadedUnits?(): Promise<Result<string[], SessionError>>;
  /** Proves that no service or queued service job owns this exact launch attempt. */
  attemptUnitAbsent?(sessionId: string): Promise<boolean>;
  /**
   * The agent processes outside the given sessions' tmux servers, and the machine's load. An
   * error when the process table, a tmux server, the load or the core count cannot be read,
   * or when an agent process's owner cannot be told.
   */
  outsideWork(sessionIds: readonly string[]): Promise<Result<OutsideWork, SessionError>>;
  /**
   * Starts `devd <argv>` outside every session's processes, so a stop of the session that
   * asked for it does not end it. Returns once the command has started, not when it ends.
   */
  detach(argv: readonly string[]): Promise<Result<void, SessionError>>;
  /**
   * One non-interactive model call outside every session: no unit starts and no row is
   * written. The answer is validated with `schema`. The call is killed at `timeoutMs`.
   * The runner uses its own environment; the caller may add variables with `env`.
   * `model` names the model for this call; unset, the runner uses its session model.
   */
  once<T>(req: {
    readonly prompt: string;
    readonly schema: ZodType<T>;
    readonly cwd: string;
    readonly timeoutMs: number;
    readonly model?: string;
    readonly noBash?: boolean;
    /**
     * The model gets no tool at all and no settings file (so no hook) is loaded. A runner that
     * cannot show this returns a `once-failed` error without starting a process.
     */
    readonly noTools?: boolean;
    readonly env?: Readonly<Record<string, string>>;
  }): Promise<
    Result<
      {
        readonly value: T;
        readonly usage: SessionUsage;
        /** The model the tool says answered, when its output names one. */
        readonly model?: string;
      },
      SessionError
    >
  >;
}

/**
 * The scan's reads of one session in this process, stopping where the scan's rule says. A
 * read the deadline cut is a failed read of its own kind; the reads before it stand. The
 * first read always starts, so `reads` never keeps its starting value.
 */
function readsOf(
  runner: SessionRunner,
  session: SessionRef,
  lines: number,
): SessionScan<ScanReads> {
  const sessionId = session.sessionId;
  let reads: ScanReads = { sessionId, status: err(late("status-failed")) };
  return {
    steps: [
      {
        read: async (limit) => {
          const status = await runner.status(session, limit);
          reads = { sessionId, status };
          return status.ok && status.value === "running";
        },
        late: () => {
          reads = { sessionId, status: err(late("status-failed")) };
        },
      },
      {
        read: async (limit) => {
          const activity = await runner.activity(session, limit);
          reads = { ...reads, activity };
          return activity.ok;
        },
        late: () => {
          reads = { ...reads, activity: err(late("idle-failed")) };
        },
      },
      {
        read: async (limit) => {
          const idle = await runner.idle(session, limit);
          reads = { ...reads, idle };
          return idle.ok;
        },
        late: () => {
          reads = { ...reads, idle: err(late("idle-failed")) };
        },
      },
      {
        read: async (limit) => {
          const pane = await runner.pane(session, lines, limit);
          reads = { ...reads, pane };
          return pane.ok;
        },
        late: () => {
          reads = { ...reads, pane: err(late("pane-failed")) };
        },
      },
    ],
    result: () => reads,
  };
}

/** A read the session's deadline cut, as a failure of the read's own kind. */
const late = (kind: "status-failed" | "idle-failed" | "pane-failed"): SessionError => ({
  kind,
  detail: SCAN_LATE_REASON,
});

/**
 * The scan's reads of each session made in this process with the runner's own reads. This
 * is what a runner on this host does for `scan`. The sessions are read side by side with the
 * worker's deadline and timeouts (see `scanEach`), so a hung session delays no other.
 */
export async function readsInProcess(
  runner: SessionRunner,
  sessions: readonly SessionRef[],
  lines: number,
  clock: Clock,
): Promise<Result<ScanReads[], SessionError>> {
  return ok(await scanEach(clock, sessions, (session) => readsOf(runner, session, lines)));
}

/** The scan's reads of `sessions` through the runner's `scan`, or in this process without one. */
export function scanReads(
  runner: SessionRunner,
  sessions: readonly SessionRef[],
  lines: number,
  clock: Clock,
): Promise<Result<ScanReads[], SessionError>> {
  return runner.scan !== undefined
    ? runner.scan(sessions, lines)
    : readsInProcess(runner, sessions, lines, clock);
}

export type SessionRunnerFactory = (deps: {
  /** Worker-owned Codex login and session state, configured on the host. */
  readonly codexHome?: string;
  readonly codexNetworkAccess?: boolean;
  /**
   * Set on a standalone install: the macOS runner starts an ordinary Engineer in the Claude
   * Bash sandbox, with these hosts added to the default list. Unset: no sandbox.
   */
  readonly engineerSandbox?: { readonly allowedHosts: readonly string[] };
  /** Read-only comparison with the current local launch, before and after strict observations. */
  readonly probeCurrent?: (session: SessionRef) => boolean;
  readonly clock: Clock;
  readonly logger: Logger;
  /** Where devd keeps its file locks. */
  readonly lockDir: string;
  /** The model every session uses, from the machine config. */
  readonly model: string;
  /** The model of one launch, when it differs from `model` by role or card class. */
  readonly modelFor?: (target: SessionTarget) => string;
  /** The context window and auto-compact percent of a role's sessions, from the machine config. */
  readonly limits?: (role: SessionTarget["role"]) => LaunchLimits;
  /** The effort level of a role's sessions, from the machine config; undefined: none. */
  readonly effort?: (role: SessionTarget["role"]) => EffortLevel | undefined;
  /** devd's own environment, for the runner's control calls (not the session's). */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Where a failed one-shot call keeps its trace: `<devd home>/once-trace`. Unset: no trace. */
  readonly traceDir?: string;
}) => SessionRunner;

/** The slug of a Planner's topic: lowercase words joined by `-`, at most 40 characters. */
export function topicSlug(text: string): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return slug.replace(/-+$/, "");
}

/**
 * `{ testSession: true }` when the devd home of `env` differs from the user's default home
 * (`DEVD_HOME` points elsewhere), compared after `resolve`; else nothing.
 */
export function testSessionOf(
  env: Readonly<Record<string, string | undefined>>,
): Pick<SessionSpec, "testSession"> {
  const own = devdHome(env);
  const normal = devdHome({ HOME: env.HOME });
  return resolve(own) === resolve(normal) ? {} : { testSession: true };
}

/** The session's name in the Claude app and in the store: `em`, `tl:<project>`, `eng:<card>` or `ver:<card>`. */
export function sessionName(target: SessionTarget): string {
  switch (target.role) {
    case "em":
      return "em";
    case "operator":
      return "ops";
    case "tl":
      return `tl:${target.project}`;
    case "planner":
      return `planner:${target.project}:${target.topic}`;
    case "retro":
      return `retro:${target.period}`;
    case "engineer":
      return `${target.verifier === true ? "ver" : "eng"}:${target.card}`;
    default:
      return assertNever(target);
  }
}

/**
 * The variables that point a process at the terminal server that hosts its session. devd names a
 * session's server from outside, so a session removes them: a bare `tmux kill-server` in a command
 * under test must not reach the server of the session itself.
 */
export const HOST_SERVER_VARIABLES: readonly string[] = ["TMUX", "TMUX_PANE"];

/** Login variables a session must never inherit: it uses the machine's claude.ai login. */
export const CREDENTIAL_VARIABLES: readonly string[] = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
];

export const VERIFIER_STAGING_SECRET_FILE = "DEVD_VERIFIER_STAGING_SECRET_FILE";
export const VERIFIER_STAGING_PROOF_TOOLS = "DEVD_VERIFIER_STAGING_PROOF_TOOLS";
export const VERIFIER_STAGING_VARIABLES: readonly string[] = [
  VERIFIER_STAGING_SECRET_FILE,
  VERIFIER_STAGING_PROOF_TOOLS,
];

/** The marker of an ordinary Codex Engineer: the only session whose hook may use the patch tool. */
export const CODEX_ENGINEER_VARIABLE = "DEVD_CODEX_ENGINEER";
export const CODEX_VERIFIER_VARIABLE = "DEVD_CODEX_VERIFIER";
/** The mailbox of `devd relay`: a session that has it sends the commands of the relay list there. */
export const RELAY_DIRECTORY_VARIABLE = "DEVD_RELAY_DIRECTORY";

/** Variables devd sets for each session; a value inherited from the caller is dropped. */
export const DEVD_VARIABLES: readonly string[] = [
  "DEVD_SESSION_ID",
  "DEVD_SESSION_SECRET",
  "DEVD_ROLE",
  "DEVD_CARD",
  "DEVD_VERIFIER",
  "DEVD_PROJECT",
  "DEVD_WORKTREE",
  "DEVD_WORKTREES",
  "DEVD_PORT_BASE",
  "COMPOSE_PROJECT_NAME",
  CODEX_ENGINEER_VARIABLE,
  CODEX_VERIFIER_VARIABLE,
  RELAY_DIRECTORY_VARIABLE,
  "DEVD_HANDOFF_SESSION_ID",
  "DEVD_HANDOFF_ROLE",
  "DEVD_HANDOFF_CARD",
  ...VERIFIER_STAGING_VARIABLES,
];

/**
 * The caller's variables a session may get: none of them a secret. A transient unit keeps
 * every variable it is given in its Environment property, where `systemctl show` prints
 * it, so anything else the caller holds (an API key, a token) is not passed.
 */
export const PASSED_NAMES: ReadonlySet<string> = new Set([
  "PATH",
  "HOME",
  "USER",
  "TERM",
  "TZ",
  "CLAUDE_CONFIG_DIR",
  "XDG_RUNTIME_DIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "LANG",
  "LANGUAGE",
  "LC_ALL",
  "LC_CTYPE",
  "LC_MESSAGES",
  "LC_COLLATE",
  "LC_TIME",
  "LC_NUMERIC",
  "LC_MONETARY",
  "DISABLE_AUTOUPDATER",
  // Neither is a secret. A role with no effort setting keeps what it inherits.
  "CLAUDE_CODE_EFFORT_LEVEL",
  "CLAUDE_CODE_ALWAYS_ENABLE_EFFORT",
]);

/** The caller's allowlisted variables, never a credential or DEVD_* variable. */
export function passedEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && PASSED_NAMES.has(k)) out[k] = v;
  for (const name of [...CREDENTIAL_VARIABLES, ...DEVD_VARIABLES]) delete out[name];
  return out;
}

/** The two host facts the `XDG_RUNTIME_DIR` default reads; a test replaces them. */
export type RunDirHelpers = {
  /** The caller's user id. */
  readonly uid: () => number;
  /** Whether a directory exists. */
  readonly exists: (path: string) => boolean;
};

const DEFAULT_RUN_DIR_HELPERS: RunDirHelpers = {
  uid: () => process.getuid?.() ?? -1,
  exists: (path) => fs.existsSync(path),
};

/**
 * Sets `XDG_RUNTIME_DIR` in `env` when it has none (unset or empty) and HOME is set: to
 * `/run/user/<uid>`, but only when that directory exists. A value in `env` is never replaced.
 * Without it `systemd-run --user` cannot reach the user's systemd.
 */
export function addRunDir(
  env: Record<string, string>,
  helpers: RunDirHelpers = DEFAULT_RUN_DIR_HELPERS,
): void {
  if ((env.XDG_RUNTIME_DIR ?? "") === "" && (env.HOME ?? "") !== "") {
    const dir = `/run/user/${helpers.uid()}`;
    if (helpers.exists(dir)) env.XDG_RUNTIME_DIR = dir;
    else delete env.XDG_RUNTIME_DIR;
  }
}

/**
 * The caller's allowlisted variables and PATH with `~/.local/bin` first: what a session
 * runs with. A non-interactive ssh login sets no `XDG_RUNTIME_DIR`, and without it
 * `systemd-run --user` cannot reach the user's systemd. So when the caller has none (unset
 * or empty), `/run/user/<uid>` is added, but only when that directory exists. A caller
 * value is never replaced.
 */
export function sessionBaseEnv(
  caller: Readonly<Record<string, string | undefined>>,
  helpers: RunDirHelpers = DEFAULT_RUN_DIR_HELPERS,
): Record<string, string> {
  const env = passedEnv(caller);
  const localBin = `${env.HOME ?? ""}/.local/bin`;
  const bins = [localBin];
  const state = caller.DEVD_HOME;
  if (state !== undefined && isAbsolute(state)) {
    env.DEVD_HOME = state;
    bins.unshift(join(state, "bin"));
  }
  const path = (env.PATH ?? "").split(":").filter((p) => p !== "" && !bins.includes(p));
  env.PATH = [...bins, ...path].join(":");
  // A running session must never have its claude replaced; a caller's own value is kept.
  env.DISABLE_AUTOUPDATER ??= "1";
  addRunDir(env, helpers);
  return env;
}

/** An Engineer's compose project name (its card id in lower case, letters, digits and hyphens only) and its port range. */
function portEnv(card: string, portBase: number | undefined): Record<string, string> {
  const name = card.toLowerCase().replace(/[^a-z0-9-]/g, "-");
  return {
    COMPOSE_PROJECT_NAME: name,
    ...(portBase === undefined ? {} : { DEVD_PORT_BASE: String(portBase) }),
  };
}

/**
 * Makes every `git clone` and `git init` of the session copy `~/.devd/git-template/<owner>/`, so
 * each clone it makes holds `.git/devd-origin` with `owner=<owner>`. The setting is appended to the
 * `GIT_CONFIG_COUNT` entries the environment has. This function only sets the variables;
 * `writeGitTemplate` writes the folder before the launch.
 */
function addGitTemplate(
  env: Record<string, string>,
  caller: Readonly<Record<string, string | undefined>>,
  target: SessionSpec["target"],
): void {
  const dir = gitTemplateDir(env, target);
  const count = Number(caller.GIT_CONFIG_COUNT ?? "0");
  let n = 0;
  // Keep the entries the caller has: git reads them in order, so ours comes last.
  for (let i = 0; Number.isInteger(count) && i < count; i++) {
    const key = caller[`GIT_CONFIG_KEY_${i}`];
    const value = caller[`GIT_CONFIG_VALUE_${i}`];
    if (key === undefined || value === undefined) continue;
    env[`GIT_CONFIG_KEY_${n}`] = key;
    env[`GIT_CONFIG_VALUE_${n}`] = value;
    n++;
  }
  env[`GIT_CONFIG_KEY_${n}`] = "init.templateDir";
  env[`GIT_CONFIG_VALUE_${n}`] = dir;
  env.GIT_CONFIG_COUNT = String(n + 1);
}

/** The owner of what a session makes: its card for an Engineer, else `role-<role>`. */
function gitTemplateOwner(target: SessionSpec["target"]): string {
  return target.role === "engineer" ? target.card : `role-${target.role}`;
}

function gitTemplateDir(env: Record<string, string>, target: SessionSpec["target"]): string {
  return join(devdHome(env), "git-template", gitTemplateOwner(target));
}

/**
 * Writes the template folder that `sessionEnv` names. A launch calls it first and refuses to start
 * when it fails: a session whose clones carry no mark would leave them for the cleanup to keep for
 * good. Returns the failure text, or null.
 */
export function writeGitTemplate(spec: SessionSpec): string | null {
  const dir = gitTemplateDir(sessionBaseEnv(spec.env), spec.target);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(join(dir, "devd-origin"), `owner=${gitTemplateOwner(spec.target)}\n`);
    return null;
  } catch (error) {
    return `could not write the clone mark template ${dir}: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/**
 * The session's environment: the caller's allowlisted variables (never a credential
 * variable), PATH with `~/.local/bin` first (where `devd` and `claude` live), and the
 * DEVD_* variables the hooks and devd commands inside the session read. DEVD_WORKTREE is
 * an Engineer's write boundary, for the pre-edit hook; DEVD_WORKTREES lists every root of a
 * card of several repos.
 */
/** Marks a verifier in its environment, so a hook of the session is named `ver:<card>`. */
function markVerifier(env: Record<string, string>, target: { readonly verifier?: boolean }): void {
  if (target.verifier === true) env.DEVD_VERIFIER = "1";
}

/** The staging file path is set only when the config has one; a worker reads the secret itself. */
function addVerifierStaging(env: Record<string, string>, staging: VerifierStaging | undefined) {
  if (staging === undefined) return;
  if (staging.secret_file !== undefined) env[VERIFIER_STAGING_SECRET_FILE] = staging.secret_file;
  env[VERIFIER_STAGING_PROOF_TOOLS] = JSON.stringify(staging.proof_tools);
}

/** The project's plain `verifier_env` values, set in a verifier session and no other. */
function addVerifierEnv(env: Record<string, string>, spec: SessionSpec): void {
  if (spec.target.role !== "engineer" || spec.target.verifier !== true) return;
  if (spec.target.tester === true) return;
  Object.assign(env, spec.verifierEnv, spec.trackerKey);
}

export function sessionEnv(
  spec: SessionSpec,
  sessionId: string,
  helpers?: RunDirHelpers,
): Record<string, string> {
  const env = sessionBaseEnv(spec.env, helpers);
  addGitTemplate(env, spec.env, spec.target);
  env.DEVD_SESSION_ID = sessionId;
  env.DEVD_ROLE = spec.target.role;
  if (spec.target.role === "tl" || spec.target.role === "planner")
    env.DEVD_PROJECT = spec.target.project;
  if (spec.target.role === "engineer") {
    env.DEVD_CARD = spec.target.card;
    env.DEVD_WORKTREE = spec.cwd;
    markVerifier(env, spec.target);
    Object.assign(env, portEnv(spec.target.card, spec.portBase));
    // The patch tool is allowed only to an ordinary Codex Engineer that devd launched with this marker.
    if (
      spec.target.launch?.runner === "codex" &&
      spec.target.verifier !== true &&
      spec.target.tester !== true
    )
      env[CODEX_ENGINEER_VARIABLE] = "1";
    if (spec.target.launch?.runner === "codex" && spec.target.verifier === true)
      env[CODEX_VERIFIER_VARIABLE] = "1";
    if (spec.worktrees !== undefined && spec.worktrees.length > 1)
      env.DEVD_WORKTREES = JSON.stringify(spec.worktrees);
    if (spec.target.tester !== true) addVerifierStaging(env, spec.verifierStaging);
    addVerifierEnv(env, spec);
  }
  return env;
}

type TranscriptMeasurements = {
  readonly usage: SessionUsage;
  readonly messages: SegmentMessage[];
} & (
  | {
      readonly buckets: SessionBuckets;
      /** What to store so the next measure reads only new bytes; absent for a whole read. */
      readonly stage?: TranscriptStage;
    }
  | { readonly buckets: null; readonly stage?: never }
);

export type TranscriptReader = {
  /** Measures the transcript from `state`, what the previous measures stored. */
  measureTranscript(
    session: SessionRef,
    state?: TranscriptState,
  ): Promise<Result<TranscriptMeasurements | null, SessionError>>;
};

export function transcriptReaderOf(runner: SessionRunner): TranscriptReader | null {
  return isTranscriptReader(runner) ? runner : null;
}

function isTranscriptReader(runner: SessionRunner): runner is SessionRunner & TranscriptReader {
  return "measureTranscript" in runner && typeof runner.measureTranscript === "function";
}

/**
 * What a runner that reads its own transcripts adds for usage segments: the model and
 * effort a launch asks for, and each transcript message with its time and model.
 */
export type SegmentReader = MessageReader & {
  segmentSettings(target: SessionTarget): {
    readonly model: string;
    readonly effort: string | null;
  };
};

/** A runner that reads the turns of a session's transcript, on its own or another machine. */
export type MessageReader = {
  messages(
    session: SessionRef,
    /** Only turns at or after this time (epoch ms); a runner that cannot filter sends all. */
    since?: number,
  ): Promise<Result<SegmentMessage[] | null, SessionError>>;
};

export function messageReaderOf(runner: SessionRunner): MessageReader | null {
  return isMessageReader(runner) ? runner : null;
}

function isMessageReader(runner: SessionRunner): runner is SessionRunner & MessageReader {
  return "messages" in runner && typeof runner.messages === "function";
}

export function segmentReaderOf(runner: SessionRunner): SegmentReader | null {
  return isSegmentReader(runner) ? runner : null;
}

function isSegmentReader(runner: SessionRunner): runner is SessionRunner & SegmentReader {
  return (
    "segmentSettings" in runner &&
    typeof runner.segmentSettings === "function" &&
    "messages" in runner &&
    typeof runner.messages === "function"
  );
}
