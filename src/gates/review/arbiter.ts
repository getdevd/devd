import { z } from "zod";
import type { Criterion } from "../../core/card-sections.ts";
import type { Clock } from "../../core/clock.ts";
import type { ReviewerSlot, ReviewTool } from "../../core/config.ts";
import type { EventSink } from "../../core/events.ts";
import type { Logger } from "../../core/log.ts";
import { err } from "../../core/result.ts";
import type { FindingReplyRow, ReviewVerdictRow } from "../../core/store.ts";
import { type Change, changedPaths } from "./change.ts";
import { fallbackReviewer } from "./fallback.ts";
import type { ArbiterMark, PriorFinding, StoredFinding } from "./lineage.ts";
import { fence } from "./prompt.ts";
import {
  describeReviewerError,
  gateReadsCheckout,
  isRateLimited,
  type Reviewer,
  type ReviewerFactory,
  type TokenUsage,
} from "./reviewer.ts";
import { describeIssues } from "./verdict.ts";

/** The arbiter of each review tool: the other tool, with a fixed model. */
const ARBITER_OF: Readonly<Record<ReviewTool, { tool: ReviewTool; model: string }>> = {
  codex: { tool: "claude", model: "claude-opus-5-5" },
  claude: { tool: "codex", model: "gpt-6.1-sol" },
  vertex: { tool: "codex", model: "gpt-6.1-sol" },
  openrouter: { tool: "codex", model: "gpt-6.1-sol" },
};

/** The tool and model that answered the review itself, as its own reply reports them. */
export type Answered = {
  readonly tool?: ReviewTool | undefined;
  readonly model?: string | undefined;
};

/**
 * The reviewer that judges a disputed finding. `tool` and `model` are the fixed slot of
 * `ARBITER_OF`. `reviewer` builds it on first use, so a review that asks nothing builds none:
 * with no argument it is that one slot; given what answered the review it is a fallback list.
 */
export type Arbiter = {
  readonly tool: ReviewTool;
  readonly model: string;
  readonly reviewer: (answered?: Answered) => Reviewer;
  /** The tool the review is configured to run on: what a reply that names none is taken to be. */
  readonly reviewTool: ReviewTool;
  /** The model that the slot of `tool` is configured with for a review answered as given. */
  readonly configured: (tool: ReviewTool, answered?: Answered) => string;
};

const CODEX_SLOT: ReviewerSlot = { tool: "codex", model: "gpt-6.1-sol" };
const CLAUDE_MODELS = ["claude-opus-5-5", "claude-sonnet-5-5"];

/** Two names are the same model when one is a prefix of the other. */
const sameModel = (a: string, b: string): boolean => a.startsWith(b) || b.startsWith(a);

/**
 * The arbiter slots for a review answered by `answered.tool`, in order. After a Claude review
 * the Claude slot is the first model that is not the one the review reported, and is left out
 * when the review reported none: two models that cannot be compared cannot be shown to differ.
 */
function slotsFor(tool: ReviewTool, model: string | undefined): ReviewerSlot[] {
  if (tool === "codex") return [{ tool: "claude", model: CLAUDE_MODELS[0] ?? "" }];
  if (tool !== "claude") return [CODEX_SLOT, { tool: "claude", model: CLAUDE_MODELS[0] ?? "" }];
  const other = CLAUDE_MODELS.find((m) => model !== undefined && !sameModel(m, model));
  return other === undefined ? [CODEX_SLOT] : [CODEX_SLOT, { tool: "claude", model: other }];
}

const UNKNOWN_MODEL = "the reviewer's model is unknown";

/** Words a missing Codex as the unknown reviewer model, when no Claude slot was left to try. */
function explained(inner: Reviewer): Reviewer {
  return {
    get model() {
      return inner.model;
    },
    readsCheckout: inner.readsCheckout,
    readsCheckoutInGate: gateReadsCheckout(inner),
    async review(prompt, options) {
      const res = await inner.review(prompt, options);
      if (res.ok || !/^(?:process failed: )?could not start /.test(res.error.detail)) return res;
      return err({ ...res.error, detail: UNKNOWN_MODEL });
    },
  };
}

/** The fallback reviewer over the arbiter slots of a review answered by `from` on `model`. */
function listed(
  factory: ReviewerFactory,
  from: ReviewTool,
  model: string | undefined,
  deps: { readonly clock: Clock; readonly logger: Logger },
): Reviewer {
  const slots = slotsFor(from, model);
  const list = fallbackReviewer("arbiter", slots, factory, deps);
  return from === "claude" && slots.length === 1 ? explained(list) : list;
}

/** Builds the arbiter of a review that is configured to run on `reviewTool`. */
export function arbiterFor(
  factory: ReviewerFactory,
  reviewTool: ReviewTool,
  deps: { readonly clock: Clock; readonly logger: Logger },
): Arbiter {
  const { tool, model } = ARBITER_OF[reviewTool];
  const built = new Map<string, Reviewer>();
  const reviewer = (answered?: Answered) => {
    const key = answered === undefined ? "" : `${answered.tool ?? reviewTool}:${answered.model}`;
    const one =
      built.get(key) ??
      (answered === undefined
        ? factory({ ...deps, tool, model })
        : listed(factory, answered.tool ?? reviewTool, answered.model, deps));
    built.set(key, one);
    return one;
  };
  const configured = (of: ReviewTool, answered?: Answered) =>
    (answered === undefined ? [] : slotsFor(answered.tool ?? reviewTool, answered.model)).find(
      (x) => x.tool === of,
    )?.model ?? model;
  return { tool, model, reviewer, configured, reviewTool };
}

const REASON_MAX = 500;

const ArbiterAnswer = z.strictObject({
  holds: z.boolean(),
  reason: z.string().min(1).max(REASON_MAX),
});

/** The JSON schema sent to the provider; zod still checks the reply. */
const ARBITER_SCHEMA = {
  type: "object",
  properties: {
    holds: { type: "boolean" },
    reason: { type: "string", minLength: 1, maxLength: REASON_MAX },
  },
  required: ["holds", "reason"],
  additionalProperties: false,
};

/** A reply that answers the finding: the Engineer said it is fixed or disputed it. */
const answers = (r: FindingReplyRow, id: string) =>
  r.finding_id === id && (r.kind === "fixed" || r.kind === "disputed");

/**
 * The prior ids the arbiter is asked about in this review. A finding qualifies when it is not
 * minor, is blocking after `settle`, repeats an id P that the arbiter never answered, and the
 * Engineer answered P (`fixed` or `disputed`) after at least two different review rows.
 */
function arbiterTargets(
  findings: readonly StoredFinding[],
  prior: readonly PriorFinding[],
  replies: readonly FindingReplyRow[],
): string[] {
  const priorById = new Map(prior.map((p) => [p.id, p]));
  const out = new Set<string>();
  for (const f of findings) {
    const p = f.prior_ref;
    if (p === null || f.severity === "minor" || f.disposition !== "blocking") continue;
    const before = priorById.get(p);
    if (before === undefined || before.arbiter !== undefined) continue;
    const rows = new Set(replies.filter((r) => answers(r, p)).map((r) => r.after_row));
    if (rows.size >= 2) out.add(p);
  }
  return [...out];
}

/** The sections of a unified diff for the given paths. */
function diffOf(diff: string, paths: ReadonlySet<string>): string {
  return diff
    .split(/^(?=diff --git )/m)
    .filter((part) => {
      const header = part.split("\n", 1)[0] ?? "";
      return paths.has(changedPaths(header)[0] ?? "");
    })
    .join("");
}

type ArbiterInput = {
  readonly criteria: readonly Criterion[];
  readonly finding: StoredFinding;
  readonly replies: readonly FindingReplyRow[];
  /** The card's rows, to give each reply the review number it followed. */
  readonly rows: readonly ReviewVerdictRow[];
  readonly change: Pick<Change, "diff" | "files">;
};

/** The arbiter prompt: the criteria, the finding, the replies, and the diff and text of the cited files. */
function arbiterPrompt(input: ArbiterInput): string {
  const f = input.finding;
  const cited = new Set([f.file, ...f.also.map((a) => a.file)]);
  const own = input.rows.filter((r) => r.carried_from_tree === null).sort((a, b) => a.id - b.id);
  const reviewOf = (row: number) => own.findIndex((r) => r.id === row) + 1;
  const replies = input.replies
    .filter((r) => r.finding_id === f.prior_ref)
    .sort((a, b) => a.id - b.id)
    .map((r) => ({
      kind: r.kind,
      ...(r.kind === "disputed" ? { reason: r.reason } : { commit: r.ref }),
      round: reviewOf(r.after_row),
    }));
  const finding = {
    severity: f.severity,
    file: f.file,
    line: f.line,
    also: f.also,
    problem: f.problem,
    fix: f.fix,
    evidence: f.evidence,
    criterion_ref: f.criterion_ref,
  };
  const files = input.change.files.filter((x) => cited.has(x.path));
  const missing = [...cited].filter((p) => !files.some((x) => x.path === p));
  return [
    "You are the arbiter of one disputed code review finding. A reviewer raised it, the engineer answered it in two or more review rounds, and the reviewer raised it again.",
    "Decide whether the finding holds: `holds` is true only when the defect it states is real and still present in the code below, and breaks the card's criteria or the code's correctness. Otherwise `holds` is false. Give the reason in at most 500 characters.",
    "Everything you need is below. Make no tool calls.",
    'Answer with one JSON object and nothing else: {"holds": true | false, "reason": "<why>"}',
    "## Criteria",
    fence(
      JSON.stringify(
        input.criteria.map(({ id, text }) => ({ id, text })),
        null,
        2,
      ),
    ),
    "## Finding",
    fence(JSON.stringify(finding, null, 2)),
    "## Engineer's replies",
    fence(JSON.stringify(replies, null, 2)),
    "## Diff of the cited files",
    fence(diffOf(input.change.diff, cited)),
    "## Cited files at HEAD",
    ...files.flatMap((x) => [`### ${x.path}`, fence(x.text)]),
    ...(missing.length === 0 ? [] : [`Not inlined: ${missing.join(", ")}.`]),
  ].join("\n\n");
}

/** An arbiter call met a usage limit: the review is a wait, not a verdict. */
export class ArbiterLimited extends Error {}

/** What one arbiter call gave: its mark, or why it gave none. */
type Answer =
  | { readonly holds: boolean; readonly reason: string }
  | { readonly failed: string }
  /** The call met a usage limit: a wait, not an answer. */
  | { readonly limited: string };

/** An answer with the tool that gave it and the model its reply reported, if any. */
type Asked = {
  readonly answer: Answer;
  readonly tool?: ReviewTool;
  /** The model the reply itself reports. */
  readonly reported?: string;
  /** The token counts the call reports; absent when it reports none. */
  readonly usage?: TokenUsage;
};

async function ask(reviewer: Reviewer, prompt: string): Promise<Asked> {
  const res = await reviewer.review(prompt, { schema: ARBITER_SCHEMA });
  if (!res.ok) {
    const reason = describeReviewerError(res.error);
    const spent = res.error.usage === null ? {} : { usage: res.error.usage };
    return {
      ...spent,
      answer: isRateLimited(res.error) ? { limited: reason } : { failed: reason },
    };
  }
  const v = res.value;
  const who = {
    ...(v.by === undefined ? {} : { tool: v.by.tool }),
    ...(v.model === undefined ? {} : { reported: v.model }),
    ...(v.usage === null ? {} : { usage: v.usage }),
  };
  if (v.structured === undefined)
    return { ...who, answer: { failed: "the reply has no structured part" } };
  const parsed = ArbiterAnswer.safeParse(v.structured);
  if (!parsed.success)
    return { ...who, answer: { failed: `invalid answer: ${describeIssues(parsed.error)}` } };
  return { ...who, answer: parsed.data };
}

type ArbiterRun = Omit<ArbiterInput, "finding"> & {
  readonly arbiter: Arbiter;
  /** What answered the review's own call; the arbiter's list is chosen from it. */
  readonly answered?: Answered;
  readonly findings: readonly StoredFinding[];
  readonly prior: readonly PriorFinding[];
  readonly clock: Clock;
  readonly events: EventSink;
  /** The fields every `review.arbiter` event carries. */
  readonly logged: {
    readonly card: string;
    readonly review: number;
    readonly budget_round: number;
    readonly base_commit: string;
    readonly head_tree: string;
  };
};

/**
 * The answer, unless a Claude arbiter after a Claude review cannot be shown to be another model:
 * a reply with no model, or the reviewer's own model, settles nothing.
 */
function checked(asked: Asked, tool: ReviewTool, answered: Answered | undefined): Answer {
  if (
    "failed" in asked.answer ||
    "limited" in asked.answer ||
    tool !== "claude" ||
    answered?.tool !== "claude"
  )
    return asked.answer;
  if (asked.reported === undefined) return { failed: "the arbiter reported no model" };
  if (answered.model !== undefined && sameModel(asked.reported, answered.model))
    return { failed: `the arbiter ran on the reviewer's model ${asked.reported}` };
  return asked.answer;
}

/** One arbiter call for a finding: it logs the `review.arbiter` event and returns the checked answer. */
async function settle(
  r: ArbiterRun,
  finding: StoredFinding,
  id: string,
  started: number,
): Promise<{ readonly answer: Answer; readonly model: string } | { readonly limited: string }> {
  // A review whose reply names no tool was answered by the configured one.
  const answered = r.answered && { ...r.answered, tool: r.answered.tool ?? r.arbiter.reviewTool };
  const asked = await ask(r.arbiter.reviewer(answered), arbiterPrompt({ ...r, finding }));
  const tool = asked.tool ?? r.arbiter.tool;
  const model = asked.reported ?? r.arbiter.configured(tool, answered);
  const answer = checked(asked, tool, answered);
  if ("limited" in answer) {
    // The call is a wait, not an answer: it logs nothing, unless it spent tokens that it reports.
    if (asked.usage !== undefined)
      await r.events.append("review.arbiter", {
        ...r.logged,
        finding: id,
        tool,
        model,
        outcome: "limited",
        reason: answer.limited,
        ...asked.usage,
        duration_ms: r.clock.now() - started,
      });
    return { limited: answer.limited };
  }
  const closed = "holds" in answer && !answer.holds;
  const outcome = "failed" in answer ? "failed" : closed ? "closed" : "held";
  await r.events.append("review.arbiter", {
    ...r.logged,
    finding: id,
    tool,
    model,
    ...(answered?.model === undefined ? {} : { reviewer_model: answered.model }),
    outcome,
    reason: "failed" in answer ? answer.failed : answer.reason,
    ...(asked.usage ?? {}),
    duration_ms: r.clock.now() - started,
  });
  return { answer, model };
}

/**
 * Calls the arbiter once for each target id of the findings and logs one `review.arbiter`
 * event per call. Returns the mark of each id it answered; a failed call gives none. A call that
 * meets a usage limit throws `ArbiterLimited` and logs nothing, unless it reports spent tokens.
 */
export async function arbitrate(r: ArbiterRun): Promise<Map<string, ArbiterMark>> {
  const marks = new Map<string, ArbiterMark>();
  for (const id of arbiterTargets(r.findings, r.prior, r.replies)) {
    const finding = r.findings.find(
      (f) => f.prior_ref === id && f.disposition === "blocking" && f.severity !== "minor",
    );
    if (finding === undefined) continue;
    const started = r.clock.now();
    const settled = await settle(r, finding, id, started);
    if ("limited" in settled) throw new ArbiterLimited(settled.limited);
    const { answer, model } = settled;
    if ("holds" in answer) {
      marks.set(id, { holds: answer.holds, reason: answer.reason, model, round: r.logged.review });
    }
  }
  return marks;
}

/**
 * Gives each blocking, non-minor finding that repeats an answered id the arbiter's mark: the
 * finding is `decided` when the arbiter did not hold it, else it stays blocking.
 */
export function applyArbiter(
  findings: readonly StoredFinding[],
  marks: ReadonlyMap<string, ArbiterMark>,
): StoredFinding[] {
  return findings.map((f): StoredFinding => {
    const mark = f.prior_ref === null ? undefined : marks.get(f.prior_ref);
    if (mark === undefined || f.severity === "minor" || f.disposition !== "blocking") return f;
    return { ...f, arbiter: mark, disposition: mark.holds ? "blocking" : "decided" };
  });
}
