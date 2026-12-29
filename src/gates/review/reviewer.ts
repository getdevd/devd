import type { Clock } from "../../core/clock.ts";
import type { ReviewerSlot, ReviewTool } from "../../core/config.ts";
import type { Logger } from "../../core/log.ts";
import type { Result } from "../../core/result.ts";
import type { EvidenceConnection } from "./evidence.ts";

/**
 * Token usage of one review call, in the columns the cards table uses. `input_tokens`
 * excludes cached input, which is counted in `cache_read_tokens`.
 */
export type TokenUsage = {
  readonly input_tokens: number;
  readonly cache_read_tokens: number;
  readonly cache_creation_tokens: number;
  readonly output_tokens: number;
};

/**
 * How an eval run shapes one model process: its arguments from the caller's own, and its
 * environment from the caller's base. Production review gives none.
 */
export type ProcessShape = {
  readonly args: (own: readonly string[]) => string[];
  readonly env: (base: Readonly<Record<string, string | undefined>>) => Record<string, string>;
};

/** A process request with the eval shape applied; the request itself without one. */
export function shaped<
  R extends {
    readonly args?: readonly string[] | undefined;
    readonly env?: Record<string, string> | undefined;
  },
>(req: R, shape: ProcessShape | undefined): R {
  if (shape === undefined) return req;
  return { ...req, args: shape.args(req.args ?? []), env: shape.env(req.env ?? process.env) };
}

/** The reviewer's final message, not yet validated, and what the call cost. */
export type ReviewerReply = {
  readonly message: string;
  readonly usage: TokenUsage | null;
  /** The `total_cost_usd` of a claude call's result; absent for codex or with no result. */
  readonly cost_usd?: number;
  /** The parsed structured output, set only when the call was given a schema and the tool returned one. */
  readonly structured?: unknown;
  /** The reviewer that answered, set by a fallback reviewer. */
  readonly by?: ReviewerSlot;
  /** The model the tool says answered; it replaces the reviewer's setting, which may be `latest`. */
  readonly model?: string;
  /** The model version: the reply's own, else the tool's CLI version, set by a fallback reviewer. */
  readonly model_version?: string;
  /** The tool uses of the call. Absent when the call could use no tool, which counts as 0. */
  readonly tool_calls?: number;
};

/**
 * The call of the reviewer that answered, as a verdict row stores it: its own tool and model,
 * the model version the reply gave (else the CLI version), and the input and output tokens
 * (input includes cached input). Null when the reply names no reviewer.
 */
export function reviewCall(
  reply: ReviewerReply,
  fallbackModel: string,
): {
  readonly tool: string;
  readonly model: string;
  readonly model_version: string | null;
  readonly input_tokens: number | null;
  readonly output_tokens: number | null;
} | null {
  if (reply.by === undefined) return null;
  const u = reply.usage;
  return {
    tool: reply.by.tool,
    model: reply.model ?? reply.by.model ?? fallbackModel,
    model_version: reply.model_version ?? null,
    input_tokens:
      u === null ? null : u.input_tokens + u.cache_read_tokens + u.cache_creation_tokens,
    output_tokens: u === null ? null : u.output_tokens,
  };
}

/** What a caller may ask of one review call. */
export type ReviewOptions = {
  /** A JSON schema for a structured part of the reply, next to the free-text message. */
  readonly schema?: object;
  /** A shorter limit for this call than the reviewer's own; the child is killed at it. */
  readonly timeoutMs?: number;
  /**
   * A checkout of the reviewed commit that the reviewer may read with file tools, confined to
   * it. Only `runReview` passes it, and only to a reviewer whose `readsCheckout` is true.
   */
  readonly checkout?: string;
  /** A per-call approved connection in an evidence-enabled spec review. */
  readonly evidence?: EvidenceConnection;
  /** Set only by an eval run: the shape of the model process. */
  readonly shape?: ProcessShape;
};

/** The limit of one call: the caller's, when it is shorter than the reviewer's own `limitMs`. */
export const callLimitMs = (options: ReviewOptions | undefined, limitMs: number): number =>
  Math.min(options?.timeoutMs ?? limitMs, limitMs);

/**
 * What is kept of a forbidden tool call. It holds no event text but `command`: `tool` is one of
 * the known tool names, matched exactly, else `unknown`.
 */
export type ForbiddenCall = {
  readonly reason: "forbidden tool call";
  readonly event_type: "error" | "turn.failed" | "item.started";
  readonly tool: string;
  /** The first 200 characters of a rejected shell command line; set only for `item.started`. */
  readonly command?: string;
};

/** A call that gave no answer. `usage` is what the session reported before it ended. */
export type ReviewerError = {
  readonly kind: "process-failed" | "timed-out" | "no-message";
  readonly detail: string;
  readonly usage: TokenUsage | null;
  /** The `total_cost_usd` of a claude call's result; absent for codex or with no result. */
  readonly cost_usd?: number;
  /** Set when the call was stopped for a forbidden tool call. */
  readonly forbidden?: ForbiddenCall;
  /** The stderr of a process that exited non-zero. Shown; read for a tool's usage-limit text only. */
  readonly stderr?: string;
  /** The tool uses of the call before it ended. Absent when it could use no tool (0). */
  readonly tool_calls?: number;
};

/** The longest part of a stderr line a codex failure detail keeps. */
const STDERR_CHARS = 300;

/**
 * The detail of a codex process that exited non-zero: `detail`, then the last non-empty
 * stderr line, cut to STDERR_CHARS. Nothing is added when stderr is empty.
 */
export function codexExitDetail(detail: string, stderr: string): string {
  const line = stderr
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "")
    .at(-1);
  return line === undefined ? detail : `${detail}: ${line.slice(0, STDERR_CHARS)}`;
}

export function describeReviewerError(error: ReviewerError): string {
  return `${error.kind}: ${codexExitDetail(error.detail, error.stderr ?? "")}`;
}

/**
 * The texts a tool prints when its account is out of quota: codex "You've hit your usage
 * limit. ... try again at Dec 12th, 2026 11:26 AM." and the claude CLI "You've hit your
 * limit ∙ resets 3pm (UTC)" or "Claude usage limit reached".
 */
const QUOTA_TEXT =
  /you['\u2019]ve hit your (?:usage )?limit|usage limit reached|limit reached\s*[∙·]\s*resets/i;

/**
 * True when the review model refused the call for quota: a `process-failed` error whose
 * detail holds the status 429 as a whole token or the phrase "Too Many Requests", or whose
 * detail or stderr holds a tool's usage-limit text. Stderr is read only for that text.
 */
export function isRateLimited(error: Pick<ReviewerError, "kind" | "detail" | "stderr">): boolean {
  if (error.kind !== "process-failed") return false;
  if (/(?<!\w)429(?!\w)|too many requests/i.test(error.detail)) return true;
  return QUOTA_TEXT.test(error.detail) || QUOTA_TEXT.test(error.stderr ?? "");
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** The offset in ms of `zone` from UTC at the instant `at`. */
function zoneOffsetMs(at: number, zone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(new Date(at));
  const n = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const local = Date.UTC(n("year"), n("month") - 1, n("day"), n("hour"), n("minute"), n("second"));
  return local - Math.floor(at / 1000) * 1000;
}

/** The instant at which the clock of `zone` shows the given wall time. */
function zonedTime(y: number, mo: number, d: number, h: number, mi: number, zone: string): number {
  const wall = Date.UTC(y, mo, d, h, mi);
  const first = wall - zoneOffsetMs(wall, zone);
  return wall - zoneOffsetMs(first, zone);
}

const hour24 = (h: number, mer: string): number => (h % 12) + (mer.toLowerCase() === "pm" ? 12 : 0);

/**
 * The time at which the quota stop in `text` ends, or null when the text states none. A codex
 * "try again at Dec 12th, 2026 11:26 AM" is a full date; a claude "resets 3pm (UTC)" names
 * a time of day, which is the next such time after `now`. A time with no zone of its own is
 * read in `timeZone`.
 */
export function quotaResetOf(
  text: string,
  now: Date,
  timeZone: string = Intl.DateTimeFormat().resolvedOptions().timeZone,
): Date | null {
  if (!QUOTA_TEXT.test(text)) return null;
  const full =
    /try again at ([A-Za-z]{3})[a-z]* (\d{1,2})(?:st|nd|rd|th)?,? (\d{4}) (\d{1,2}):(\d{2})\s*([AP]M)/i.exec(
      text,
    );
  if (full !== null) {
    const month = MONTHS.indexOf((full[1] ?? "").toLowerCase());
    if (month < 0) return null;
    const at = zonedTime(
      Number(full[3]),
      month,
      Number(full[2]),
      hour24(Number(full[4]), full[6] ?? "am"),
      Number(full[5]),
      timeZone,
    );
    return new Date(at);
  }
  const daily = /resets\s+(\d{1,2})(?::(\d{2}))?\s*([ap]m)(?:\s*\(([^)]+)\))?/i.exec(text);
  if (daily === null) return null;
  const zone = daily[4] ?? timeZone;
  try {
    const shown = new Date(now.getTime() + zoneOffsetMs(now.getTime(), zone));
    const at = zonedTime(
      shown.getUTCFullYear(),
      shown.getUTCMonth(),
      shown.getUTCDate(),
      hour24(Number(daily[1]), daily[3] ?? "am"),
      Number(daily[2] ?? 0),
      zone,
    );
    return new Date(at > now.getTime() ? at : at + 86_400_000);
  } catch {
    return null;
  }
}

/**
 * The adapter for one fresh review session. `claude --print` and `codex exec` are the two
 * implementations. Without a checkout the prompt holds everything the reviewer needs, so it
 * never has to read a file.
 */
export interface Reviewer {
  /** The model setting this reviewer was given: a model name, or `LATEST_MODEL`. */
  readonly model: string;
  /**
   * True when `devd review` gives this reviewer a checkout of the reviewed commit to read
   * with file tools, and a prompt that lists the changed paths instead of their text.
   */
  readonly readsCheckout: boolean;
  /** The tool of the first reviewer tried; a fallback reviewer sets it. Absent for a plain reviewer. */
  readonly firstTool?: ReviewerSlot["tool"] | undefined;
  /**
   * False when the code review gate must not give this reviewer a checkout although it reads
   * one in a spec review. Absent means the same as `readsCheckout`.
   */
  readonly readsCheckoutInGate?: boolean;
  review(prompt: string, options?: ReviewOptions): Promise<Result<ReviewerReply, ReviewerError>>;
}

/** Whether the code review gate gives the reviewer a checkout. */
export const gateReadsCheckout = (r: Reviewer): boolean =>
  r.readsCheckout && r.readsCheckoutInGate !== false;

/**
 * The model setting that selects the review tool's own default model. The host's tool
 * configuration may change that model; a machine that needs a fixed reviewer sets a name.
 */
export const LATEST_MODEL = "latest";

/**
 * Every reviewer obeys `model`: a specific name selects exactly that model, and
 * `LATEST_MODEL` selects whatever model the reviewer's tool uses when it is given none.
 */
export type ReviewerFactory = (deps: {
  readonly model: string;
  readonly tool: ReviewTool;
  readonly clock: Clock;
  readonly logger: Logger;
}) => Reviewer;
