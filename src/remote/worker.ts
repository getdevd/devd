import { z } from "zod";
import { EngineerRuntime } from "../core/config.ts";
import { assertNever, err, ok, type Result } from "../core/result.ts";
import type { RunOutput } from "../core/run.ts";
import { SessionBuckets, SessionUsage, VerificationRow } from "../core/store.ts";
import { CodexRebasePlan, MAX_BUNDLE_BYTES } from "../sessions/codex/handoff.ts";
import { isCardBranchName } from "../sessions/codex/staging.ts";
import { type AdoptRequest, type NeedsCheckRequest, StartRequest } from "./start-request.ts";
import type { Transport, TransportError } from "./transport.ts";

/** Why a worker call gave no answer HQ can use. */
export type WorkerCallError =
  /** A transport error other than a timeout: the remote command never ran. */
  | { readonly kind: "not-run"; readonly detail: string }
  /** A timeout, or the transport threw: the remote command may have run. */
  | { readonly kind: "no-answer"; readonly detail: string }
  /** The reply is not one valid JSON line for the verb. */
  | { readonly kind: "bad-reply"; readonly detail: string }
  /**
   * The worker's devd does not know the verb: it is older than HQ's (a machine sync that
   * failed leaves a worker on its old binary). Nothing about any session was read.
   */
  | { readonly kind: "unknown-verb"; readonly detail: string };

/**
 * True when a refusal text, local or from a worker reply, is the box ledger at its cap. A worker
 * reply is `failed` with a reason, so the full flag is read from the text on the HQ side.
 */
export function isBoxFullReason(reason: string): boolean {
  return /\brefused box-full: box full: /.test(reason);
}

const Failed = z.strictObject({ result: z.literal("failed"), reason: z.string() });

export const CodexAttemptRequest = z.strictObject({
  session_id: z.uuid(),
  attempt_hash: z.string().regex(/^[0-9a-f]{64}$/),
});
export type CodexAttemptRequest = z.infer<typeof CodexAttemptRequest>;
export const CodexPublishRequest = CodexAttemptRequest.extend({
  commit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
});
export type CodexPublishRequest = z.infer<typeof CodexPublishRequest>;
export const CodexBundleRequest = CodexPublishRequest.extend({
  default_branch: z.string().min(1),
});
export type CodexBundleRequest = z.infer<typeof CodexBundleRequest>;
const CodexPublishReply = z.discriminatedUnion("result", [
  z.strictObject({
    result: z.literal("published"),
    commit: CodexPublishRequest.shape.commit,
  }),
  Failed,
]);

const MAX_BUNDLE_TEXT = Math.ceil(MAX_BUNDLE_BYTES / 3) * 4;
const CodexBundleReply = z.discriminatedUnion("result", [
  z.strictObject({
    result: z.literal("bundle"),
    branch: z.string().refine(isCardBranchName, "a card branch"),
    base: CodexPublishRequest.shape.commit,
    bundle: z.string().min(4).max(MAX_BUNDLE_TEXT),
  }),
  Failed,
]);

export const CodexVerifyInput = z.strictObject({
  full: z.boolean(),
  check: z.string().min(1).optional(),
  base: z.string().min(1).optional(),
});
export type CodexVerifyInput = z.infer<typeof CodexVerifyInput>;
export const CodexVerifyRequest = CodexPublishRequest.extend({
  verify: CodexVerifyInput,
  secret: z.string().regex(/^[0-9a-f]{64}$/),
});
export type CodexVerifyRequest = z.infer<typeof CodexVerifyRequest>;
const CodexVerifyReply = z.discriminatedUnion("result", [
  z.strictObject({
    result: z.literal("verified"),
    code: z.number().int(),
    stdout: z.string(),
    stderr: z.string(),
  }),
  z.strictObject({ result: z.literal("rebase-needed"), plan: CodexRebasePlan }),
  Failed,
]);

export const CodexReviewInput = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("code"), json: z.boolean() }),
  z.strictObject({
    kind: z.literal("reply"),
    finding: z.string().min(1).max(1024),
    choice: z.enum(["fixed", "decided-by", "disputed"]),
    value: z.string().min(1).max(8192),
  }),
]);
export type CodexReviewInput = z.infer<typeof CodexReviewInput>;
export const CodexReviewRequest = CodexPublishRequest.extend({
  review: CodexReviewInput,
  secret: CodexVerifyRequest.shape.secret,
});
export type CodexReviewRequest = z.infer<typeof CodexReviewRequest>;
const CodexReviewReply = z.discriminatedUnion("result", [
  CodexVerifyReply.options[0].extend({ result: z.literal("reviewed") }),
  Failed,
]);

export const CodexVerificationRequest = CodexPublishRequest.extend({
  base: CodexPublishRequest.shape.commit,
  tree: CodexPublishRequest.shape.commit,
  stage: z.enum(["static", "full"]),
});
export type CodexVerificationRequest = z.infer<typeof CodexVerificationRequest>;
const CodexVerificationReply = z.discriminatedUnion("result", [
  z.strictObject({ result: z.literal("verification"), row: VerificationRow.nullable() }),
  Failed,
]);

/** Remaining caller budget, not a new timeout for each observation. No secrets. */
export const ProbeLiveRequest = z.strictObject({
  session_id: z.uuid(),
  name: z.string().min(1),
  runtime: EngineerRuntime,
  native_session_id: z.uuid().optional(),
  handle: z.string().min(1),
  attempt_hash: z.string().regex(/^[0-9a-f]{64}$/),
  timeout_ms: z.number().finite().positive().max(5_000),
});
export type ProbeLiveRequest = z.infer<typeof ProbeLiveRequest>;
const ProbeLiveReply = z.discriminatedUnion("result", [
  z.strictObject({
    result: z.literal("ok"),
    session_id: z.uuid(),
    attempt_hash: z.string().regex(/^[0-9a-f]{64}$/),
    live: z.boolean(),
  }),
  Failed,
]);
type ProbeLiveReply = z.infer<typeof ProbeLiveReply>;

const Started = z.strictObject({
  result: z.enum(["started", "already-running"]),
  session_id: z.string(),
  name: z.string(),
  handle: z.string(),
  cwd: z.string(),
  branch: z.string(),
  native_session_id: z.uuid().optional(),
  /** Every worktree of a card of several repositories, the primary first. */
  worktrees: z
    .array(
      z.strictObject({
        repo_key: z.string(),
        path: z.string(),
        branch: z.string(),
        clone_root: z.string().optional(),
      }),
    )
    .optional(),
  retained_clone_root: z.string().optional(),
  /** The sha256 of the session's secret; the raw secret never leaves the worker. */
  secret_hash: z.string().regex(/^[0-9a-f]{64}$/),
  /** What this machine's check of each machine need found. */
  machine_checks: z.array(z.strictObject({ name: z.string(), has: z.boolean() })).optional(),
});
const StartReply = z.discriminatedUnion("result", [Started, Failed]);
export type StartReply = z.infer<typeof StartReply>;

const AdoptReply = z.discriminatedUnion("result", [
  z.strictObject({ result: z.enum(["adopted", "already-known"]), session_id: z.string() }),
  Failed,
]);
type AdoptReply = z.infer<typeof AdoptReply>;

const LiveReply = z.discriminatedUnion("result", [
  z.strictObject({
    result: z.literal("ok"),
    sessions: z.array(z.strictObject({ session_id: z.string(), name: z.string() })),
    /** Agent processes that belong to no session in `sessions`. */
    foreign: z.array(z.strictObject({ pid: z.number().int(), command: z.string() })),
    /** The 1-minute load average and the core count. */
    load1: z.number().nonnegative().finite(),
    cores: z.number().int().min(1),
    /** The worker box ledger: live slots (devd and external) and the cap. Absent when unreadable. */
    box: z.strictObject({ n: z.number().int().min(0), cap: z.number().int().min(1) }).optional(),
  }),
  Failed,
]);
type LiveReply = z.infer<typeof LiveReply>;

const Unknown = z.strictObject({ result: z.literal("unknown"), session_id: z.string() });

export const StartReceiptRequest = StartRequest.pick({
  attempt: true,
  project: true,
  card: true,
  model: true,
  launch: true,
  verifier: true,
  tester: true,
  repos: true,
}).extend({ retire_if_absent: z.literal(true).optional() });
export type StartReceiptRequest = z.infer<typeof StartReceiptRequest>;
const StartReceiptReply = z.discriminatedUnion("result", [
  Started,
  Unknown,
  z.strictObject({ result: z.literal("retired"), session_id: z.uuid() }),
  Failed,
]);
type StartReceiptReply = z.infer<typeof StartReceiptReply>;

const StatusReply = z.discriminatedUnion("result", [
  z.strictObject({
    result: z.enum(["running", "stopped", "no-pane"]),
    session_id: z.string(),
    name: z.string(),
    handle: z.string(),
    cwd: z.string(),
  }),
  Unknown,
  Failed,
]);
type StatusReply = z.infer<typeof StatusReply>;

const UsageReply = z.discriminatedUnion("result", [
  z.strictObject({
    result: z.literal("ok"),
    session_id: z.string(),
    usage: SessionUsage.nullable(),
  }),
  Unknown,
  Failed,
]);
type UsageReply = z.infer<typeof UsageReply>;

const BucketsReply = z.discriminatedUnion("result", [
  z.strictObject({
    result: z.literal("ok"),
    session_id: z.string(),
    buckets: SessionBuckets.nullable(),
  }),
  Unknown,
  Failed,
]);
type BucketsReply = z.infer<typeof BucketsReply>;

/** One counted turn of a session's transcript, as a worker sends it to HQ. */
const WireMessage = z.strictObject({
  id: z.string().min(1),
  model: z.string().nullable(),
  tool: z.string().optional(),
  cli_version: z.string().nullable().optional(),
  // Optional, so a reply of an older worker still parses.
  calls_tool: z.boolean().optional(),
  background: z.string().nullable().optional(),
  prompted_after: z.boolean().optional(),
  at: z.number().int().nonnegative(),
  usage: SessionUsage,
});

const MessagesReply = z.discriminatedUnion("result", [
  z.strictObject({
    result: z.literal("ok"),
    session_id: z.string(),
    messages: z.array(WireMessage).nullable(),
  }),
  Unknown,
  Failed,
]);
type MessagesReply = z.infer<typeof MessagesReply>;

const IdleReply = z.discriminatedUnion("result", [
  z.strictObject({
    result: z.literal("ok"),
    session_id: z.string(),
    idle_s: z.number().int().nonnegative().nullable(),
  }),
  Unknown,
  Failed,
]);
type IdleReply = z.infer<typeof IdleReply>;

const PaneReply = z.discriminatedUnion("result", [
  z.strictObject({ result: z.literal("ok"), text: z.string() }),
  z.strictObject({ result: z.literal("no-pane"), session_id: z.string() }),
  Unknown,
  Failed,
]);
type PaneReply = z.infer<typeof PaneReply>;

const KeysReply = z.discriminatedUnion("result", [
  z.strictObject({ result: z.literal("ok") }),
  Unknown,
  Failed,
]);
type KeysReply = z.infer<typeof KeysReply>;

const ActivityReply = z.discriminatedUnion("result", [
  z.strictObject({
    result: z.literal("ok"),
    session_id: z.string(),
    quiet_s: z.number().int().nonnegative(),
    tool_running: z.boolean().nullable(),
  }),
  Unknown,
  Failed,
]);
type ActivityReply = z.infer<typeof ActivityReply>;

/**
 * The reads of several sessions in one call: per requested id, in request order, each verb's
 * own reply up to the first that stops the reads (see `ScanReads`).
 */
const ScanReply = z.discriminatedUnion("result", [
  z.strictObject({
    result: z.literal("ok"),
    sessions: z.array(
      z.strictObject({
        session_id: z.string(),
        status: StatusReply,
        activity: ActivityReply.optional(),
        idle: IdleReply.optional(),
        pane: PaneReply.optional(),
      }),
    ),
  }),
  Failed,
]);
type ScanReply = z.infer<typeof ScanReply>;

/**
 * What a pass reads of a machine, in one answer: each session row not recorded gone with the
 * reads a scan makes, its usage and its worktree head and branch, then the machine's load,
 * foreign processes and disk use, and the cards that have a live verify. Read-only: the worker
 * records nothing and runs no command of its own beyond these reads.
 */
const SnapshotReply = z.discriminatedUnion("result", [
  z.strictObject({
    result: z.literal("ok"),
    /** The pane lines each session's `pane` read holds. */
    lines: z.number().int().min(1),
    sessions: z.array(
      z.strictObject({
        session_id: z.string(),
        name: z.string(),
        /** The unit's own status: "stopped" is a unit that has ended. */
        status: StatusReply,
        activity: ActivityReply.optional(),
        idle: IdleReply.optional(),
        pane: PaneReply.optional(),
        usage: UsageReply.optional(),
        buckets: BucketsReply.optional(),
        /** The turns at or after the `since` HQ asked for this session; `messages_since` echoes it. */
        messages: MessagesReply.optional(),
        messages_since: z.number().int().nonnegative().nullable().optional(),
        /** The worktree's HEAD and branch; null when it cannot be read. */
        head: z.string().nullable().optional(),
        branch: z.string().nullable().optional(),
      }),
    ),
    foreign: z.array(z.strictObject({ pid: z.number().int(), command: z.string() })),
    load1: z.number().nonnegative().finite(),
    cores: z.number().int().min(1),
    disk: z
      .strictObject({ percent: z.number().int().min(0).max(100), available_bytes: z.number() })
      .nullable(),
    /** Cards of the listed rows, and the ones among them with a verify that runs. */
    verify_checked: z.array(z.string()),
    verify_live: z.array(z.string()),
  }),
  Failed,
]);
export type SnapshotReply = z.infer<typeof SnapshotReply>;

const StopReply = z.discriminatedUnion("result", [
  z.strictObject({
    result: z.enum(["stopped", "already-gone"]),
    session_id: z.string(),
    name: z.string(),
    warnings: z.array(z.string()).optional(),
    path: z
      .strictObject({
        path: z.enum(["exit", "term", "kill"]),
        survivors: z.number().int().optional(),
      })
      .optional(),
  }),
  Unknown,
  Failed,
]);
type StopReply = z.infer<typeof StopReply>;

const SweepReply = z.discriminatedUnion("result", [
  z.strictObject({
    result: z.literal("swept"),
    session_id: z.string(),
    killed: z.number().int().nonnegative(),
  }),
  Unknown,
  Failed,
]);
type SweepReply = z.infer<typeof SweepReply>;

const StopUnitReply = z.discriminatedUnion("result", [
  z.strictObject({
    result: z.enum(["stopped", "not-running", "still-running"]),
    session_id: z.string(),
  }),
  Failed,
]);
type StopUnitReply = z.infer<typeof StopUnitReply>;

const ResumeReply = z.discriminatedUnion("result", [
  z.strictObject({
    /** `already-running`: the session runs there and this call resumed nothing. */
    result: z.enum(["resumed", "already-running"]),
    session_id: z.string(),
    name: z.string(),
    /** The sha256 of the session's new secret; the raw secret stays on the worker. */
    secret_hash: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  Unknown,
  z.strictObject({
    result: z.literal("failed"),
    reason: z.string(),
    /** Set when nothing started because the conversation file to continue is gone. */
    conversation_gone: z.literal(true).optional(),
    /** Set when a process started with a new secret before the resume failed. */
    secret_hash: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
  }),
]);
type ResumeReply = z.infer<typeof ResumeReply>;

const VerifyResetReply = z.discriminatedUnion("result", [
  z.strictObject({
    result: z.literal("cleared"),
    expired: z.number().int().nonnegative(),
    kept: z.number().int().nonnegative(),
    /** True when the card was not blocked and the host changed nothing; an older host omits it. */
    nothing: z.boolean().optional(),
  }),
  Failed,
]);
type VerifyResetReply = z.infer<typeof VerifyResetReply>;

const VerifyLiveReply = z.discriminatedUnion("result", [
  z.strictObject({ result: z.literal("live"), running: z.boolean() }),
  Failed,
]);
type VerifyLiveReply = z.infer<typeof VerifyLiveReply>;

const NeedsCheckReply = z.discriminatedUnion("result", [
  z.strictObject({
    result: z.literal("ok"),
    machine_checks: z.array(z.strictObject({ name: z.string(), has: z.boolean() })),
  }),
  Failed,
]);
type NeedsCheckReply = z.infer<typeof NeedsCheckReply>;

/** What HQ sends to ask whether one variable is set in the credentials file of a machine. */
export const CredentialCheckRequest = z.strictObject({
  name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
});
export type CredentialCheckRequest = z.infer<typeof CredentialCheckRequest>;

/** The answer: whether the variable is set. The value never leaves the machine. */
const CredentialCheckReply = z.discriminatedUnion("result", [
  z.strictObject({ result: z.literal("ok"), set: z.boolean() }),
  Failed,
]);
type CredentialCheckReply = z.infer<typeof CredentialCheckReply>;

/** What HQ sends to run a need's check command on a machine. */
export const CheckRunRequest = z.strictObject({ command: z.string().min(1) });
export type CheckRunRequest = z.infer<typeof CheckRunRequest>;

const CheckRunReply = z.discriminatedUnion("result", [
  z.strictObject({
    result: z.literal("ok"),
    exit: z.number().int().nullable(),
    timed_out: z.boolean(),
  }),
  Failed,
]);
type CheckRunReply = z.infer<typeof CheckRunReply>;

/**
 * What HQ sends to run the second check of a red main on a machine: the clone `root`, the test
 * command, the commit, the check ids and the limit of the run.
 */
export const BaseCheckRequest = z.strictObject({
  root: z.string().min(1),
  test_cmd: z.tuple([z.string().min(1)]).rest(z.string()),
  commit: z.string().regex(/^[0-9a-f]{40,64}$/),
  ids: z.array(z.string().min(1)).min(1),
  timeout_ms: z.number().int().positive(),
});
export type BaseCheckRequest = z.infer<typeof BaseCheckRequest>;

/** How the ids ran, with the last lines of the output of a run that had failures. */
export const BaseCheckReply = z.discriminatedUnion("result", [
  z.strictObject({
    result: z.literal("ok"),
    host: z.string(),
    run: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("done"), failed: z.array(z.string()) }),
      z.strictObject({ kind: z.literal("timeout") }),
      z.strictObject({ kind: z.literal("none") }),
    ]),
    tail: z.string(),
  }),
  Failed,
]);
export type BaseCheckReply = z.infer<typeof BaseCheckReply>;

/** Time added to the run limit for the checkout, the git reads and the reply. */
const BASE_CHECK_MARGIN_MS = 180_000;

export const LoginRequest = z.strictObject({ runner: EngineerRuntime.optional() });

const LoginReply = z.strictObject({ logged_in: z.boolean() });
type LoginReply = z.infer<typeof LoginReply>;

export type WorkerClient = {
  probeLive?(
    alias: string,
    request: ProbeLiveRequest,
    signal?: AbortSignal,
  ): Promise<Result<ProbeLiveReply, WorkerCallError>>;
  startReceipt?(
    alias: string,
    req: StartReceiptRequest,
    timeoutMs?: number,
  ): Promise<Result<StartReceiptReply, WorkerCallError>>;
  start(alias: string, req: StartRequest): Promise<Result<StartReply, WorkerCallError>>;
  /** Records a rehomed session on the machine, with its worktree; starts nothing. */
  adopt?(alias: string, req: AdoptRequest): Promise<Result<AdoptReply, WorkerCallError>>;
  /** `timeoutMs` replaces the default call timeout. */
  live(alias: string, timeoutMs?: number): Promise<Result<LiveReply, WorkerCallError>>;
  status(alias: string, id: string): Promise<Result<StatusReply, WorkerCallError>>;
  /** `timeoutMs` replaces the default call timeout. */
  usage(
    alias: string,
    id: string,
    timeoutMs?: number,
  ): Promise<Result<UsageReply, WorkerCallError>>;
  buckets(
    alias: string,
    id: string,
    timeoutMs?: number,
  ): Promise<Result<BucketsReply, WorkerCallError>>;
  /**
   * The session's counted turns at or after `since` (epoch ms), from its transcript on the
   * machine. A machine too old for the verb answers `unknown-verb`.
   */
  messages?(
    alias: string,
    id: string,
    since: number | undefined,
    timeoutMs?: number,
  ): Promise<Result<MessagesReply, WorkerCallError>>;
  idle(alias: string, id: string): Promise<Result<IdleReply, WorkerCallError>>;
  pane(
    alias: string,
    id: string,
    lines: number,
    styled?: boolean,
  ): Promise<Result<PaneReply, WorkerCallError>>;
  keys(
    alias: string,
    id: string,
    keys: { readonly text: string } | "Enter" | "Escape" | "Down" | "Up",
  ): Promise<Result<KeysReply, WorkerCallError>>;
  activity(alias: string, id: string): Promise<Result<ActivityReply, WorkerCallError>>;
  /** The status, activity, idle and pane reads of each session, with `lines` pane lines, in one call. */
  scan?(
    alias: string,
    ids: readonly string[],
    lines: number,
  ): Promise<Result<ScanReply, WorkerCallError>>;
  /**
   * All the pure reads of a pass for the machine, in one call (see `SnapshotReply`). A machine
   * too old for the verb answers `unknown-verb`.
   */
  snapshot?(
    alias: string,
    lines: number,
    timeoutMs?: number,
    /** Per session id, the time the session's turns are read from; absent: all its turns. */
    since?: Readonly<Record<string, number>>,
  ): Promise<Result<SnapshotReply, WorkerCallError>>;
  stop(alias: string, id: string): Promise<Result<StopReply, WorkerCallError>>;
  /** Whether a `devd verify` of the card runs on the machine. Read-only. */
  verifyLive?(alias: string, card: string): Promise<Result<VerifyLiveReply, WorkerCallError>>;
  /** Runs the machine-need checks on the machine, apart from any start. */
  needsCheck?(
    alias: string,
    req: NeedsCheckRequest,
  ): Promise<Result<NeedsCheckReply, WorkerCallError>>;
  /** Whether the variable is set in the credentials file of the machine. Read-only. */
  credentialCheck?(
    alias: string,
    req: CredentialCheckRequest,
  ): Promise<Result<CredentialCheckReply, WorkerCallError>>;
  /** Runs the check command of an owner need on the machine. */
  checkRun?(alias: string, req: CheckRunRequest): Promise<Result<CheckRunReply, WorkerCallError>>;
  /** Runs the second check of a red main on the machine; see `BaseCheckRequest`. */
  baseCheck?(
    alias: string,
    req: BaseCheckRequest,
  ): Promise<Result<BaseCheckReply, WorkerCallError>>;
  /** Kills the processes a done session's ended unit left. */
  sweep?(alias: string, id: string): Promise<Result<SweepReply, WorkerCallError>>;
  /** `timeoutMs` replaces the default call timeout. */
  stopUnit(
    alias: string,
    id: string,
    timeoutMs?: number,
  ): Promise<Result<StopUnitReply, WorkerCallError>>;
  /** `timeoutMs` replaces the default call timeout; the call's ssh child is killed at it. */
  login(
    alias: string,
    timeoutMs?: number,
    runner?: EngineerRuntime,
  ): Promise<Result<LoginReply, WorkerCallError>>;
  resume(
    alias: string,
    id: string,
    message: string,
    cardText?: {
      readonly connection: string;
      readonly title: string;
      readonly description: string;
    },
    /** The tools and the model the resume chose; sent only when set, so an old worker takes the rest. */
    choice?: { readonly extraTools?: readonly string[]; readonly model?: string },
    /** The id of a new conversation to start; sent only when set. */
    conversationId?: string,
    /** True when the card is reopened; sent only when true. */
    reopened?: boolean,
    /** True when the stored conversation file is gone and `conversationId` replaces it; sent only when true. */
    conversationGone?: boolean,
  ): Promise<Result<ResumeReply, WorkerCallError>>;
};

const START_TIMEOUT_MS = 180_000;
const VERB_TIMEOUT_MS = 30_000;
/**
 * A stop covers the pane reads and key sends (10 s each), the clean-exit wait (30 s),
 * `systemctl stop` (60 s), the status read after it (30 s) and the survivor kill, so its call
 * outlasts them all: HQ then gets the reply and records the path.
 */
const STOP_VERB_TIMEOUT_MS = 180_000;

function describeTransportError(error: TransportError): string {
  switch (error.kind) {
    case "unknown-machine":
      return `no machine named ${error.machine}`;
    case "invalid-request":
      return error.detail;
    case "spawn-failed":
      return `could not start ${error.executable}: ${error.detail}`;
    case "unreachable":
    case "key-rejected":
    case "host-key-changed":
      return error.detail;
    case "timeout":
      return `no answer within ${error.timeoutMs} ms`;
    default:
      return assertNever(error);
  }
}

/** The one JSON object stdout holds, or why it does not. */
function parseReply<T extends z.ZodType>(
  schema: T,
  stdout: string,
): Result<z.infer<T>, WorkerCallError> {
  const text = stdout.trim();
  // A printed reply is one line; JSON.parse alone would accept an object spread over several.
  if (/[\r\n]/.test(text))
    return err({ kind: "bad-reply", detail: "the reply is not one JSON line" });
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return err({
      kind: "bad-reply",
      detail: text === "" ? "the reply is empty" : "the reply is not one JSON object",
    });
  }
  const parsed = schema.safeParse(json);
  return parsed.success
    ? ok(parsed.data)
    : err({ kind: "bad-reply", detail: z.prettifyError(parsed.error) });
}

/** Exit codes a shell gives for a command it found but could not run (126) or not find (127). */
const NOT_RUN_EXIT_CODES: ReadonlySet<number> = new Set([126, 127]);

/** The first non-blank line of stderr, cut to a bounded length, or "no output". */
function firstErrorLine(stderr: string): string {
  const line = stderr.split(/\r?\n/).find((l) => l.trim() !== "");
  return line?.trim().slice(0, 200) ?? "no output";
}

/** The error for a reply HQ must not read: a shell that could not run `devd`, or a refused exit. */
function refusal(
  alias: string,
  verb: string,
  out: { exitCode: number | null; stdout: string; stderr: string },
  refuseExit: number | undefined,
): WorkerCallError | null {
  const { exitCode, stdout, stderr } = out;
  const first = firstErrorLine(stderr);
  // The shell could not run `devd`: nothing began, so HQ may treat the call as not made.
  if (exitCode !== null && NOT_RUN_EXIT_CODES.has(exitCode) && stdout.trim() === "")
    return {
      kind: "not-run",
      detail: `devd worker ${verb} did not run on ${alias} (exit ${exitCode}): ${first}`,
    };
  if (exitCode === refuseExit)
    return {
      kind: "bad-reply",
      detail: `devd worker ${verb} on ${alias} exited ${exitCode}: ${first}`,
    };
  return null;
}

/** The usage exit `devd worker` gives for a verb it does not have. */
const WORKER_USAGE_EXIT = 2;

/**
 * True when `devd worker` refused the verb as unknown: the usage exit, no reply, and its
 * "unknown command" line. Any other usage exit (a request it could not read) is not this.
 */
function unknownVerb(out: { exitCode: number | null; stdout: string; stderr: string }): boolean {
  return (
    out.exitCode === WORKER_USAGE_EXIT &&
    out.stdout.trim() === "" &&
    out.stderr.startsWith("devd worker: unknown command")
  );
}

/** ssh's own failure exit. With a started command and no stdout, the reply did not arrive. */
const SSH_FAILED_EXIT = 255;

function lostReply(res: Awaited<ReturnType<Transport["exec"]>>): boolean {
  return res.ok && res.value.exitCode === SSH_FAILED_EXIT && res.value.stdout.trim() === "";
}

type CallOptions = {
  readonly verbMayBeNew?: boolean;
  readonly signal?: AbortSignal;
  readonly maxOutputBytes?: number;
  /** Only for a verb the worker answers the same way when it gets the request twice. */
  readonly repeatLostReply?: boolean;
};

/**
 * Calls the verb unless the transport holds the machine: a recent call there could not start
 * its command, so this one would only wait out the same timeout.
 */
function callWorker<T extends z.ZodType>(
  transport: Transport,
  alias: string,
  verb: string,
  request: object,
  timeoutMs: number,
  schema: T,
  refuseExit?: number,
  opts: CallOptions = {},
): Promise<Result<z.infer<T>, WorkerCallError>> {
  const held = transport.held?.(alias) ?? null;
  if (held !== null) return Promise.resolve(err({ kind: "not-run", detail: `skipped: ${held}` }));
  return callStarted(transport, alias, verb, request, timeoutMs, schema, refuseExit, opts);
}

async function callStarted<T extends z.ZodType>(
  transport: Transport,
  alias: string,
  verb: string,
  request: object,
  timeoutMs: number,
  schema: T,
  refuseExit: number | undefined,
  opts: CallOptions,
): Promise<Result<z.infer<T>, WorkerCallError>> {
  if (opts.signal?.aborted) return err({ kind: "no-answer", detail: "probe cancelled" });
  const exec = () =>
    transport.exec(alias, ["devd", "worker", verb], {
      timeoutMs,
      stdin: JSON.stringify(request),
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.maxOutputBytes === undefined ? {} : { maxOutputBytes: opts.maxOutputBytes }),
    });
  let res: Awaited<ReturnType<Transport["exec"]>>;
  try {
    res = await exec();
    // ssh failed after the command began, so the reply is lost and the command may still
    // have done its work. The second call gets the answer the first one could not carry.
    if (opts.repeatLostReply === true && lostReply(res)) res = await exec();
  } catch (e) {
    return err({ kind: "no-answer", detail: e instanceof Error ? e.message : String(e) });
  }
  if (opts.signal?.aborted) return err({ kind: "no-answer", detail: "probe cancelled" });
  if (!res.ok) {
    return err({
      kind: res.error.kind === "timeout" ? "no-answer" : "not-run",
      detail: describeTransportError(res.error),
    });
  }
  return readWorkerReply(alias, verb, res.value, schema, refuseExit, opts);
}

function readWorkerReply<T extends z.ZodType>(
  alias: string,
  verb: string,
  response: RunOutput,
  schema: T,
  refuseExit: number | undefined,
  opts: CallOptions,
): Result<z.infer<T>, WorkerCallError> {
  const { stdout } = response;
  if (opts.maxOutputBytes !== undefined && response.truncated)
    return err({ kind: "bad-reply", detail: "worker reply exceeded its output limit" });
  if (opts.verbMayBeNew === true && unknownVerb(response))
    return err({
      kind: "unknown-verb",
      detail: `the devd on ${alias} does not know the ${verb} verb: run devd machine sync`,
    });
  const refused = refusal(alias, verb, response, refuseExit);
  if (refused !== null) return err(refused);
  const parsed = parseReply(schema, stdout);
  if (parsed.ok || stdout.trim() !== "") return parsed;
  // No reply at all: the exit code and the first error line say what ended the call.
  return err({
    kind: "bad-reply",
    detail: `the reply is empty (exit ${response.exitCode}): ${firstErrorLine(response.stderr)}`,
  });
}

/**
 * Asks a machine to clear the verify cap of a card in its store. The request names the
 * card only: the machine takes it from HQ's channel and reads no caller from it.
 */
export function verifyResetCall(
  transport: Transport,
  alias: string,
  card: string,
): Promise<Result<VerifyResetReply, WorkerCallError>> {
  return callWorker(transport, alias, "verify-reset", { card }, VERB_TIMEOUT_MS, VerifyResetReply);
}

/**
 * Reads the head commit of a local branch in a worktree on a machine, read-only. Null when the
 * branch does not exist there. An unpushed commit is seen too.
 */
export async function branchHeadCall(
  transport: Transport,
  alias: string,
  cwd: string,
  branch: string,
): Promise<Result<string | null, WorkerCallError>> {
  let res: Awaited<ReturnType<Transport["exec"]>>;
  try {
    res = await transport.exec(
      alias,
      ["git", "-C", cwd, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`],
      { timeoutMs: VERB_TIMEOUT_MS },
    );
  } catch (e) {
    return err({ kind: "no-answer", detail: e instanceof Error ? e.message : String(e) });
  }
  if (!res.ok)
    return err({
      kind: res.error.kind === "timeout" ? "no-answer" : "not-run",
      detail: describeTransportError(res.error),
    });
  const { exitCode, stdout, stderr } = res.value;
  const sha = stdout.trim();
  if (exitCode === 0 && /^[0-9a-f]{40,64}$/.test(sha)) return ok(sha);
  // `--quiet` makes an absent branch exit 1 with no output.
  if (exitCode === 1 && sha === "" && stderr.trim() === "") return ok(null);
  return err({
    kind: "bad-reply",
    detail: `git rev-parse on ${alias} exited ${exitCode}: ${stderr.trim() || "no output"}`,
  });
}

/** Calls `devd worker <verb>` on a machine and reads its reply; only exit 126 and 127 are read. */
export function stopCodexAttemptCall(
  transport: Transport,
  alias: string,
  request: CodexAttemptRequest,
) {
  return callWorker(transport, alias, "codex-stop", request, 120_000, StopUnitReply);
}

export const CodexCleanupRequest = CodexAttemptRequest.extend({ check: z.boolean() });
type CodexCleanupRequest = z.infer<typeof CodexCleanupRequest>;

const CodexCleanupReply = z.discriminatedUnion("result", [
  z.strictObject({ result: z.literal("cleaned") }),
  Failed,
]);

export function cleanCodexAttemptCall(
  transport: Transport,
  alias: string,
  request: CodexCleanupRequest,
) {
  return callWorker(transport, alias, "codex-cleanup", request, VERB_TIMEOUT_MS, CodexCleanupReply);
}

export const CODEX_VERIFY_TIMEOUT_MS = 60 * 60 * 1_000;
export const CODEX_PUBLICATION_TIMEOUT_MS = CODEX_VERIFY_TIMEOUT_MS + 30_000;

export function verifyCodexCall(transport: Transport, alias: string, request: CodexVerifyRequest) {
  return callWorker(
    transport,
    alias,
    "codex-verify",
    request,
    CODEX_VERIFY_TIMEOUT_MS,
    CodexVerifyReply,
  );
}

export function publishCodexCall(
  transport: Transport,
  alias: string,
  request: CodexPublishRequest,
) {
  return callWorker(transport, alias, "codex-publish", request, 120_000, CodexPublishReply);
}

export function codexBundleCall(transport: Transport, alias: string, request: CodexBundleRequest) {
  return callWorker(
    transport,
    alias,
    "codex-bundle",
    request,
    120_000,
    CodexBundleReply,
    undefined,
    {
      maxOutputBytes: MAX_BUNDLE_TEXT + 4096,
    },
  );
}

export function codexVerificationCall(
  transport: Transport,
  alias: string,
  request: CodexVerificationRequest,
  timeoutMs: number,
) {
  return callWorker(
    transport,
    alias,
    "codex-verification",
    request,
    Math.min(timeoutMs, VERB_TIMEOUT_MS),
    CodexVerificationReply,
  );
}

export function reviewCodexCall(transport: Transport, alias: string, request: CodexReviewRequest) {
  return callWorker(
    transport,
    alias,
    "codex-review",
    request,
    CODEX_VERIFY_TIMEOUT_MS,
    CodexReviewReply,
  );
}

/** Calls `devd worker <verb>` on a machine and reads its reply; only exit 126 and 127 are read. */
export function workerClient(
  transport: Transport,
  reads?: { wrap(client: WorkerClient): WorkerClient },
): WorkerClient {
  const client = rawWorkerClient(transport);
  return reads === undefined ? client : reads.wrap(client);
}

function rawWorkerClient(transport: Transport): WorkerClient {
  const call = <T extends z.ZodType>(
    alias: string,
    verb: string,
    request: object,
    timeoutMs: number,
    schema: T,
    refuseExit?: number,
  ) => callWorker(transport, alias, verb, request, timeoutMs, schema, refuseExit);
  return {
    probeLive: (alias, request, signal) => {
      const parsed = ProbeLiveRequest.safeParse(request);
      if (!parsed.success)
        return Promise.resolve(err({ kind: "not-run", detail: "invalid strict probe request" }));
      return callWorker(
        transport,
        alias,
        "probe-live",
        parsed.data,
        request.timeout_ms,
        ProbeLiveReply,
        undefined,
        { verbMayBeNew: true, ...(signal ? { signal } : {}) },
      );
    },
    startReceipt: (alias, req, timeoutMs) =>
      callWorker(
        transport,
        alias,
        "start-receipt",
        req,
        timeoutMs ?? VERB_TIMEOUT_MS,
        StartReceiptReply,
        undefined,
        {
          verbMayBeNew: true,
        },
      ),
    start: (alias, req) => call(alias, "start", req, START_TIMEOUT_MS, StartReply),
    adopt: (alias, req) =>
      callWorker(transport, alias, "adopt", req, VERB_TIMEOUT_MS, AdoptReply, undefined, {
        verbMayBeNew: true,
        repeatLostReply: true,
      }),
    live: (alias, timeoutMs) => call(alias, "live", {}, timeoutMs ?? VERB_TIMEOUT_MS, LiveReply),
    status: (alias, id) => call(alias, "status", { session_id: id }, VERB_TIMEOUT_MS, StatusReply),
    usage: (alias, id, timeoutMs) =>
      call(alias, "usage", { session_id: id }, timeoutMs ?? VERB_TIMEOUT_MS, UsageReply),
    buckets: (alias, id, timeoutMs) =>
      call(alias, "buckets", { session_id: id }, timeoutMs ?? VERB_TIMEOUT_MS, BucketsReply),
    messages: (alias, id, since, timeoutMs) =>
      callWorker(
        transport,
        alias,
        "messages",
        since === undefined ? { session_id: id } : { session_id: id, since },
        timeoutMs ?? VERB_TIMEOUT_MS,
        MessagesReply,
        undefined,
        { verbMayBeNew: true },
      ),
    idle: (alias, id) => call(alias, "idle", { session_id: id }, VERB_TIMEOUT_MS, IdleReply),
    pane: (alias, id, lines, styled) =>
      call(
        alias,
        "pane",
        styled === true ? { session_id: id, lines, styled: true } : { session_id: id, lines },
        VERB_TIMEOUT_MS,
        PaneReply,
      ),
    keys: (alias, id, keys) =>
      call(
        alias,
        "keys",
        keys === "Enter"
          ? { session_id: id, enter: true }
          : keys === "Escape"
            ? { session_id: id, escape: true }
            : keys === "Down"
              ? { session_id: id, down: true }
              : keys === "Up"
                ? { session_id: id, up: true }
                : { session_id: id, text: keys.text },
        VERB_TIMEOUT_MS,
        KeysReply,
      ),
    activity: (alias, id) =>
      call(alias, "activity", { session_id: id }, VERB_TIMEOUT_MS, ActivityReply),
    scan: (alias, ids, lines) =>
      callWorker(
        transport,
        alias,
        "scan",
        { session_ids: ids, lines },
        VERB_TIMEOUT_MS,
        ScanReply,
        undefined,
        { verbMayBeNew: true },
      ),
    snapshot: (alias, lines, timeoutMs, since) =>
      callWorker(
        transport,
        alias,
        "snapshot",
        since === undefined || Object.keys(since).length === 0 ? { lines } : { lines, since },
        timeoutMs ?? VERB_TIMEOUT_MS,
        SnapshotReply,
        undefined,
        { verbMayBeNew: true },
      ),
    stop: (alias, id) => call(alias, "stop", { session_id: id }, STOP_VERB_TIMEOUT_MS, StopReply),
    verifyLive: (alias, card) =>
      call(alias, "verify-live", { card }, VERB_TIMEOUT_MS, VerifyLiveReply),
    needsCheck: (alias, req) =>
      callWorker(
        transport,
        alias,
        "needs-check",
        req,
        START_TIMEOUT_MS,
        NeedsCheckReply,
        undefined,
        { verbMayBeNew: true },
      ),
    credentialCheck: (alias, req) =>
      callWorker(
        transport,
        alias,
        "credential-check",
        req,
        VERB_TIMEOUT_MS,
        CredentialCheckReply,
        undefined,
        { verbMayBeNew: true },
      ),
    checkRun: (alias, req) =>
      callWorker(transport, alias, "check-run", req, START_TIMEOUT_MS, CheckRunReply, undefined, {
        verbMayBeNew: true,
      }),
    baseCheck: (alias, req) =>
      callWorker(
        transport,
        alias,
        "base-check",
        req,
        req.timeout_ms + BASE_CHECK_MARGIN_MS,
        BaseCheckReply,
        undefined,
        { verbMayBeNew: true },
      ),
    sweep: (alias, id) => call(alias, "sweep", { session_id: id }, VERB_TIMEOUT_MS, SweepReply),
    stopUnit: (alias, id, timeoutMs) =>
      call(alias, "stop-unit", { session_id: id }, timeoutMs ?? VERB_TIMEOUT_MS, StopUnitReply),
    login: (alias, timeoutMs, runner) =>
      call(
        alias,
        "login",
        runner === undefined || runner === "claude" ? {} : { runner },
        timeoutMs ?? VERB_TIMEOUT_MS,
        LoginReply,
        2,
      ),
    // A resume whose reply is lost leaves the session running under a secret HQ does not
    // hold. The worker answers a repeat with `already-running` and that secret's hash.
    resume: (alias, id, message, cardText, choice, conversationId, reopened, conversationGone) =>
      callWorker(
        transport,
        alias,
        "resume",
        {
          session_id: id,
          message,
          ...(cardText === undefined ? {} : { card_text: cardText }),
          ...(choice?.extraTools === undefined ? {} : { extra_tools: choice.extraTools }),
          ...(choice?.model === undefined ? {} : { model: choice.model }),
          ...(conversationId === undefined ? {} : { conversation_id: conversationId }),
          ...(reopened === true ? { reopened } : {}),
          ...(conversationGone === true ? { conversation_gone: true } : {}),
        },
        VERB_TIMEOUT_MS,
        ResumeReply,
        undefined,
        { repeatLostReply: true },
      ),
  };
}
