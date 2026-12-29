import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  type CriterionRecord,
  describeCriteriaError,
  readCriteria,
  renderRecord,
  storedRecords,
} from "../../core/card-criteria.ts";
import { type Criterion, describeDecidedError, parseDecided } from "../../core/card-sections.ts";
import type { Clock } from "../../core/clock.ts";
import { type EventSink, localSink } from "../../core/events.ts";
import {
  type ExtraFile,
  extraFilesOf,
  fileListOf,
  isProtected,
  withReasons,
} from "../../core/extra-files.ts";
import { CardId } from "../../core/ids.ts";
import { acquireLock, describeLockError } from "../../core/locks.ts";
import type { Logger } from "../../core/log.ts";
import { assertNever, err, ok, type Result } from "../../core/result.ts";
import type { RunDeps } from "../../core/run.ts";
import {
  type CountedBudget,
  capOf,
  FIX_ROUND_CAP,
  type FindingReplyResult,
  type FindingReplyRow,
  type FindingWaiverRow,
  HARD_CAP,
  type NewReviewVerdict,
  RAISE_STEP,
  type RaisedBudget,
  REBASE_REVIEW_CAP,
  type RecordFindingReplyInput,
  type ReviewBudget,
  type ReviewVerdictRow,
  type Store,
  type WaiveFindingInput,
  type WaiveResult,
  WaiversChangedError,
} from "../../core/store.ts";
import {
  type Change,
  type ChangeError,
  changedPaths,
  describeChangeError,
  inlineDelta,
  type ReviewKey,
  readChange,
  readChanges,
} from "./change.ts";

export { changedPaths };

import { type Answered, type Arbiter, ArbiterLimited, applyArbiter, arbitrate } from "./arbiter.ts";
import { makeCheckout } from "./checkout.ts";
import {
  type ArbiterMark,
  citedFiles,
  type LineageEvent,
  normalizeAnswer,
  priorFindings,
  type StoredFinding,
  scopeMatches,
} from "./lineage.ts";
import {
  type BuiltPrompt,
  budgetPrompt,
  checkoutPrompt,
  PROMPT_LIMIT,
  type ReviewCard,
} from "./prompt.ts";
import {
  describeReviewerError,
  gateReadsCheckout,
  isRateLimited,
  LATEST_MODEL,
  type Reviewer,
  reviewCall,
  type TokenUsage,
} from "./reviewer.ts";
import { type SettleEvent, type SettleInput, settle, verdictOf } from "./settle.ts";
import { VERDICT_SCHEMA, type Verdict, verdictOfStructured } from "./verdict.ts";
import type { VerifyResults } from "./verify-results.ts";

/**
 * Why a call to HQ's review ledger failed. `unreachable`: HQ did not answer and nothing
 * ran. `may-have-run`: a write was sent and its reply was lost. `rejected`: HQ answered
 * with an error.
 */
export class HqLedgerError extends Error {
  readonly kind: "unreachable" | "may-have-run" | "rejected";
  /** Set when HQ refused the call because this devd is older than HQ's. */
  readonly mismatch: boolean;

  constructor(kind: HqLedgerError["kind"], detail: string, mismatch = false) {
    super(detail);
    this.name = "HqLedgerError";
    this.kind = kind;
    this.mismatch = mismatch;
  }
}

/** The one line a command prints for a failed ledger call. */
export function describeLedgerError(e: HqLedgerError): string {
  switch (e.kind) {
    case "unreachable":
      return "HQ down, retry";
    case "may-have-run":
      return `the write to HQ may have run; check HQ before you repeat it (${e.message})`;
    default:
      return e.message;
  }
}

type Maybe<T> = T | Promise<T>;

/**
 * The review budget and the verdicts, where they live. On HQ, and on a machine with no
 * `hq` in its config, this is the `Store`. On a worker it is HQ's store, over
 * `devd hq-store`: a call then returns a promise and may throw `HqLedgerError`. Await
 * every call.
 */
export type ReviewLedger = {
  reviewBudget(card: string): Maybe<ReviewBudget>;
  hasVerdictAtOtherBase(card: string, baseCommit: string): Maybe<boolean>;
  latestReviewVerdictForCard(card: string): Maybe<ReviewVerdictRow | null>;
  reviewVerdictsForCard(card: string): Maybe<ReviewVerdictRow[]>;
  /** The PASS rows a rebase carried over; they are not rounds, so the list above omits them. */
  carriedVerdictsForCard(card: string): Maybe<ReviewVerdictRow[]>;
  recordNoVerdictAttempt(card: string): Maybe<void>;
  recordReviewVerdict(row: NewReviewVerdict): Maybe<void>;
  reviewPassed(card: string, baseCommit: string, headTree: string): Maybe<boolean>;
  markRebased(card: string): Maybe<void>;
  carryReview(
    card: string,
    from: { readonly base: string; readonly tree: string },
    to: { readonly base: string; readonly tree: string },
  ): Maybe<boolean>;
  findingWaiversForCard(card: string): Maybe<FindingWaiverRow[]>;
  pendingWaiversForCard(card: string): Maybe<FindingWaiverRow[]>;
  recheckWaiver(card: string, finding: string, kept: boolean): Maybe<{ readonly kind: string }>;
  waiveFinding(input: WaiveFindingInput): Maybe<WaiveResult>;
  findingRepliesForCard(card: string): Maybe<FindingReplyRow[]>;
  recordFindingReply(input: RecordFindingReplyInput): Maybe<FindingReplyResult>;
};

/** Review calls that ended without a valid verdict, per card. Never reset or raised. */
const NO_VERDICT_LIMIT = 3;

export { FIX_ROUND_CAP, HARD_CAP, RAISE_STEP, REBASE_REVIEW_CAP };

type Budget = CountedBudget;

export { capOf };

/** What `devd review raise-cap` did: the budget it chose, the rounds added, the cap now. */
export type CapRaised = {
  readonly budget: RaisedBudget;
  readonly applied: number;
  readonly cap: number;
  /** The landing commit when the card landed: nothing was raised then. */
  readonly landed?: string | undefined;
  /** The changed paths that no Decided scope names; nothing was raised then. */
  readonly scope?: readonly string[] | undefined;
  /** Why `to` was refused; nothing was raised then. */
  readonly refused?: string | undefined;
};

/** Why `to` cannot be the card's cap now, or undefined when it can or is absent. */
export function capTargetRefusal(
  store: Store,
  card: string,
  to: number | undefined,
): { readonly why: string; readonly cap: number } | undefined {
  if (to === undefined) return undefined;
  const b = store.reviewBudget(card);
  const rebase = b.rebased_at !== null || b.rebase_rounds_used > 0;
  const cap = capOf(rebase ? "rebase" : "normal", b);
  if (Number.isInteger(to) && to > cap && to <= HARD_CAP) return undefined;
  return {
    cap,
    why: `--to must be a whole number above the current cap of ${cap} and not above ${HARD_CAP}`,
  };
}

/**
 * Adds `RAISE_STEP` rounds to the budget the card is in: the rebase-review rounds once
 * `devd ship` rebased it or one was used, else the fix rounds. Logs `review.cap-raised`
 * unless the cap was already at `HARD_CAP`, when nothing changes and `applied` is 0.
 * With `to`, the cap becomes `to` instead; a `to` that is not a whole number above the cap
 * and within `HARD_CAP` is refused (`refused`) and changes nothing.
 */
export function raiseCapBy(store: Store, card: string, to?: number): CapRaised {
  const b = store.reviewBudget(card);
  const budget: RaisedBudget = b.rebased_at !== null || b.rebase_rounds_used > 0 ? "rebase" : "fix";
  const landed = store.landingCommit(CardId.parse(card));
  // A card with a review row after its newest landing is still in review: its budget counts the
  // rows of its newest landing only. A landed card with none is refused.
  if (landed !== null && !store.hasReviewSinceLanding(card)) {
    const cap = capOf(budget === "rebase" ? "rebase" : "normal", b);
    return { budget, applied: 0, cap, landed };
  }
  const refused = capTargetRefusal(store, card, to);
  if (refused !== undefined) return { budget, applied: 0, cap: refused.cap, refused: refused.why };
  const { applied, cap } = store.addReviewCap(card, budget, to);
  if (applied > 0) store.appendEvent("review.cap-raised", { card, cap, budget });
  return { budget, applied, cap };
}

/**
 * Raises the card's review cap by one fix round, once, and logs `review.cap-raised`.
 * `by` names who raised it when it was not a person. Returns false, and logs nothing,
 * when the cap was already raised.
 */
export function raiseCap(store: Store, card: string, by?: "poll"): boolean {
  if (!store.raiseReviewCap(card)) return false;
  const cap = capOf("normal", store.reviewBudget(card));
  const data = { card, cap, budget: "fix" };
  store.appendEvent("review.cap-raised", by === undefined ? data : { ...data, by });
  return true;
}

type ReviewRefusal =
  | { readonly kind: "cap-reached"; readonly roundsUsed: number; readonly cap: number }
  | { readonly kind: "rebase-cap-reached"; readonly roundsUsed: number; readonly cap: number }
  | { readonly kind: "no-verdict-limit"; readonly attempts: number; readonly limit: number }
  | {
      readonly kind: "no-verify-pass";
      readonly baseCommit: string;
      readonly headTree: string;
      /** The repo that has no PASS, for a card of several repositories. */
      readonly repoKey?: string;
    }
  | { readonly kind: "same-tree"; readonly round: number }
  /** Extra files with no `Extra-file:` line, or an empty reason. */
  | { readonly kind: "extra-file-no-reason"; readonly files: readonly string[] }
  /** Extra files that are protected: only a Decided scope allows them. */
  | { readonly kind: "extra-file-protected"; readonly files: readonly string[] };

export type ReviewOutcome =
  | {
      readonly kind: "verdict";
      readonly budget: Budget;
      readonly round: number;
      readonly cap: number;
      readonly baseCommit: string;
      readonly headTree: string;
      readonly verdict: StoredVerdict;
    }
  | {
      readonly kind: "no-verdict";
      readonly attempt: number;
      readonly limit: number;
      readonly reason: string;
    }
  | { readonly kind: "rate-limited"; readonly reason: string }
  | { readonly kind: "refused"; readonly refusal: ReviewRefusal };

/** Failures before the reviewer is called. They use no round and no attempt. */
export type ReviewError =
  | { readonly kind: "busy"; readonly detail: string }
  | { readonly kind: "card"; readonly detail: string }
  | { readonly kind: "change"; readonly error: ChangeError }
  /** The prompt is over the limit with no file inlined. */
  | { readonly kind: "prompt-too-large"; readonly chars: number; readonly limit: number }
  /** The ledger on HQ failed; no verdict and no count is made up from it. */
  | { readonly kind: "hq"; readonly detail: string };

export function describeReviewError(error: ReviewError): string {
  switch (error.kind) {
    case "busy":
      return `another review of this card is running: ${error.detail}`;
    case "card":
      return error.detail;
    case "change":
      return describeChangeError(error.error);
    case "prompt-too-large":
      return `the review prompt is ${error.chars} characters with no file inlined, over the limit of ${error.limit}; split the card`;
    case "hq":
      return error.detail;
    default:
      return assertNever(error);
  }
}

export type ReviewRequest = {
  readonly card: string;
  readonly repo: string;
  /** The default branch to measure from; unset, as `devd verify` picks it. */
  readonly baseBranch: string | undefined;
  /** The key of a card of several repositories, from `cardKeyOf`; `repo` is its first part. */
  readonly key?: ReviewKey;
};

export type ReviewDeps = {
  readonly store: Store;
  /** The corrected live checks and rehearsal results the review reads; unset or empty when there are none. */
  readonly rehearsalNotes?: string | undefined;
  /** Where the budget and the verdicts live; unset, the `store`. */
  readonly ledger?: ReviewLedger;
  /** Where `review.refused` and `review.call` go; unset, the `store`. */
  readonly events?: EventSink;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly reviewer: Reviewer;
  readonly verifyResults: VerifyResults;
  /** Holds one lock file per card, so two reviews of a card never run at once. */
  readonly lockDir: string;
  readonly readCard: () => Promise<Result<ReviewCard, string>>;
  /** Reads the committed change; unset, `readChange` (a test hook). */
  readonly readChange?: typeof readChange;
  /** Makes the checkout of a reviewer that reads one; unset, `makeCheckout` (a test hook). */
  readonly makeCheckout?: typeof makeCheckout;
  /** Judges a finding the Engineer answered in two rounds; unset, no finding is judged. */
  readonly arbiter?: Arbiter;
};

const noUsage = {
  input_tokens: null,
  cache_read_tokens: null,
  cache_creation_tokens: null,
  output_tokens: null,
};

type Allowance = {
  readonly refusal: ReviewRefusal | null;
  readonly budget: Budget;
  readonly used: number;
  readonly cap: number;
};

/**
 * Once the card was rebased, its reviews use the rebase-review rounds only. A card counts
 * as rebased when `devd ship` marked it, or when an earlier verdict is at another base.
 */
export async function allowanceFor(
  ledger: ReviewLedger,
  card: string,
  baseCommit: string,
): Promise<Allowance> {
  const b = await ledger.reviewBudget(card);
  const rebased = b.rebased_at !== null || (await ledger.hasVerdictAtOtherBase(card, baseCommit));
  const budget: Budget = rebased ? "rebase" : "normal";
  const cap = capOf(budget, b);
  const used = rebased ? b.rebase_rounds_used : b.rounds_used;
  if (b.no_verdict_attempts >= NO_VERDICT_LIMIT) {
    const attempts = b.no_verdict_attempts;
    const refusal: ReviewRefusal = { kind: "no-verdict-limit", attempts, limit: NO_VERDICT_LIMIT };
    return { refusal, budget, used, cap };
  }
  if (used >= cap) {
    const kind = rebased ? "rebase-cap-reached" : "cap-reached";
    return { refusal: { kind, roundsUsed: used, cap }, budget, used, cap };
  }
  return { refusal: null, budget, used, cap };
}

/** A verdict whose findings carry their ids. */
type StoredVerdict = { readonly verdict: "PASS" | "FAIL"; readonly findings: StoredFinding[] };

type Normalized = {
  verdict: StoredVerdict;
  events: (LineageEvent | SettleEvent)[];
};

/**
 * Gives the findings of a valid answer their ids, settles them by the rules in code and
 * computes the verdict.
 */
function lineage(
  answer: Verdict,
  ctx: Parameters<typeof normalizeAnswer>[1],
  settling: Pick<
    SettleInput,
    "decided" | "criteria" | "prior" | "changedPaths" | "delta" | "extraFiles"
  >,
): Normalized {
  const n = normalizeAnswer(answer.findings, ctx);
  const s = settle({
    card: ctx.card,
    round: ctx.round,
    findings: n.findings,
    modelVerdict: answer.verdict,
    ...settling,
  });
  return {
    verdict: { verdict: s.verdict, findings: s.findings },
    events: [...n.events, ...s.events],
  };
}

/**
 * One `devd review` call. Refusals come first, before the card is read. A change with no
 * PASS `devd verify` result for its base commit and tree id is refused too, with no round used.
 * A call that ends with no valid verdict (process error, timeout, a message that fails
 * the schema) counts one attempt and uses no fix round. A call the review model rate
 * limited counts no attempt and uses no round: the caller waits and calls again. Every call is logged as a
 * `review.call` event.
 */
export async function runReview(
  req: ReviewRequest,
  deps: ReviewDeps,
): Promise<Result<ReviewOutcome, ReviewError>> {
  mkdirSync(deps.lockDir, { recursive: true });
  const lock = await acquireLock(
    join(deps.lockDir, `review-${req.card}.lock`),
    { timeoutMs: 0 },
    { clock: deps.clock },
  );
  if (!lock.ok) return err({ kind: "busy", detail: describeLockError(lock.error) });
  try {
    return await reviewLocked(req, deps);
  } catch (e) {
    if (e instanceof HqLedgerError) return err({ kind: "hq", detail: describeLedgerError(e) });
    throw e;
  } finally {
    lock.value.release();
  }
}

/** Why a review refuses a card's text, or null: a malformed Decided block or criteria section. */
export function cardTextRefusal(description: string): string | null {
  const decided = parseDecided(description);
  if (!decided.ok) return `the card has a ${describeDecidedError(decided.error)}`;
  const criteria = readCriteria(description);
  return criteria.ok ? null : `the card has a ${describeCriteriaError(criteria.error)}`;
}

/** The card text, or why it cannot be reviewed: a failed read or a malformed Decided block. */
async function readReviewCard(deps: ReviewDeps): Promise<Result<ReviewCard, string>> {
  const card = await deps.readCard();
  if (!card.ok) return card;
  const refused = cardTextRefusal(card.value.description);
  return refused === null ? card : err(refused);
}

/** The model of the call, and the tool when a fallback reviewer says which one answered. */
function answeredBy(
  res: Awaited<ReturnType<Reviewer["review"]>>,
  reviewer: Reviewer,
): { model: string; tool?: string; first_tool?: string; reported_model?: string } {
  const model = reviewer.model;
  const by = res.ok ? res.value.by : undefined;
  const reported = res.ok ? res.value.model : undefined;
  return {
    ...(reviewer.firstTool === undefined ? {} : { first_tool: reviewer.firstTool }),
    ...(by === undefined ? { model } : { model: by.model ?? LATEST_MODEL, tool: by.tool }),
    ...(reported === undefined ? {} : { reported_model: reported }),
  };
}

/** The tool and model the review's own reply reports; the tool defaults to none. */
function answeredOf(res: Awaited<ReturnType<Reviewer["review"]>>): Answered {
  if (!res.ok) return {};
  return { tool: res.value.by?.tool, model: res.value.model };
}

/** The call of the reviewer that answered, for the verdict row; null when no reviewer is named. */
function callOf(res: Awaited<ReturnType<Reviewer["review"]>>, model: string) {
  return res.ok ? reviewCall(res.value, model) : null;
}

function usageOf(res: Awaited<ReturnType<Reviewer["review"]>>): TokenUsage | typeof noUsage {
  return (res.ok ? res.value.usage : res.error.usage) ?? noUsage;
}

/** The tool uses of the call; a reply without a count could use no tool. */
function toolCallsOf(res: Awaited<ReturnType<Reviewer["review"]>>): number {
  return (res.ok ? res.value.tool_calls : res.error.tool_calls) ?? 0;
}

/** The reviewer's answer, or why the call has none. */
function answerOf(res: Awaited<ReturnType<Reviewer["review"]>>) {
  return res.ok
    ? verdictOfStructured(res.value.structured)
    : { invalid: describeReviewerError(res.error) };
}

/** The records of a card text that is not saved, or the validator's reason. */
function draftCriteria(description: string): Result<readonly CriterionRecord[], string> {
  const read = readCriteria(description);
  return read.ok ? ok(read.value) : err(describeCriteriaError(read.error));
}

/**
 * The criteria the reviewer sees: the saved records of the card, the reason when they hold an
 * error; a text that is not saved yet is read from its own text.
 */
function reviewCriteria(
  store: Store,
  card: string,
  description: string,
): Result<readonly Criterion[], string> {
  const saved = store.criteriaOf(card);
  const records = saved.status === "no-text" ? draftCriteria(description) : storedRecords(saved);
  return records.ok
    ? ok(records.value.map((c) => ({ id: `C${c.n}`, text: renderRecord(c) })))
    : records;
}

/** The card text and its criteria, or why the card cannot be reviewed. */
async function readReviewInput(
  deps: ReviewDeps,
  card: string,
): Promise<Result<{ card: ReviewCard; criteria: readonly Criterion[] }, string>> {
  const read = await readReviewCard(deps);
  if (!read.ok) return read;
  const criteria = reviewCriteria(deps.store, card, read.value.description);
  return criteria.ok
    ? ok({ card: read.value, criteria: criteria.value })
    : err(`the card has a ${criteria.error}`);
}

/** The extra files of the whole branch, each with its reason; none for a card with no file list. */
function extraFilesOfChange(change: Change, description: string): ExtraFile[] {
  const keys = change.parts?.map((p) => p.key) ?? [];
  const touched = change.touched ?? changedPaths(change.diff);
  const extra = extraFilesOf(touched, fileListOf(description), scopeMatches, keys);
  return withReasons(extra, change.messages ?? [], keys);
}

/** The refusal of extra files that are protected or have no reason, or null. */
function extraFileRefusal(
  extras: readonly ExtraFile[],
  change: Change,
): Extract<ReviewRefusal, { kind: "extra-file-no-reason" | "extra-file-protected" }> | null {
  const keys = change.parts?.map((p) => p.key) ?? [];
  const guarded = extras.filter((e) => isProtected(e.path, keys)).map((e) => e.path);
  if (guarded.length > 0) return { kind: "extra-file-protected", files: guarded };
  const bare = extras.filter((e) => e.reason === "").map((e) => e.path);
  return bare.length > 0 ? { kind: "extra-file-no-reason", files: bare } : null;
}

/** The `review.call` field of the extra files; none for a change with no extra file. */
const extraLog = (extras: readonly ExtraFile[]) =>
  extras.length === 0 ? {} : { extra_files: extras.map((e) => ({ ...e })) };

/** Logs the refusal of extra files and gives it as the outcome; no reviewer is called. */
async function refuseExtras(
  events: EventSink,
  card: string,
  refusal: Extract<ReviewRefusal, { kind: "extra-file-no-reason" | "extra-file-protected" }>,
): Promise<Result<ReviewOutcome, ReviewError>> {
  await events.append("review.refused", { card, reason: refusal.kind, files: [...refusal.files] });
  return ok({ kind: "refused", refusal });
}

/** What the prompt needs from the card text and the card's earlier reviews. */
async function readHistory(
  ledger: ReviewLedger,
  card: string,
  description: string,
  criteria: readonly Criterion[],
) {
  const waivers = await ledger.findingWaiversForCard(card);
  const replies = await ledger.findingRepliesForCard(card);
  const rows = await ledger.reviewVerdictsForCard(card);
  const decided = parseDecided(description);
  const entries = decided.ok ? decided.value : [];
  return {
    rows,
    waivers,
    replies,
    round: rows.length + 1,
    checkingFixes: rows.at(-1)?.verdict === "FAIL",
    criteria,
    decided: entries,
    prior: priorFindings(rows, waivers, replies, entries),
  };
}

/** Record attempts a review makes while the card's waivers keep changing. */
const RECORD_ATTEMPTS = 3;

/** True when the ledger refused a row because the card's waivers are not the ones it settled with. */
function isWaiversChanged(e: unknown): boolean {
  if (e instanceof WaiversChangedError) return true;
  return (
    e instanceof HqLedgerError && e.kind === "rejected" && e.message.includes("waivers changed")
  );
}

/**
 * Records the settled verdict. When the ledger refuses it because the card's waivers changed,
 * settles the same answer again with the waivers as they are now, at most `RECORD_ATTEMPTS`
 * times in all. Returns the settlement that was recorded.
 */
async function recordSettled(
  ledger: ReviewLedger,
  r: {
    readonly first: Normalized;
    readonly waivers: readonly FindingWaiverRow[];
    readonly settleAgain: (waivers: readonly FindingWaiverRow[]) => Normalized;
    readonly row: (n: Normalized, waiversSeen: number) => NewReviewVerdict;
  },
): Promise<Normalized> {
  let settled = r.first;
  let waivers = r.waivers;
  for (let attempt = 1; ; attempt++) {
    try {
      await ledger.recordReviewVerdict(r.row(settled, waivers.length));
      return settled;
    } catch (e) {
      if (!isWaiversChanged(e)) throw e;
      if (attempt >= RECORD_ATTEMPTS) {
        const times = `${RECORD_ATTEMPTS} times while the review was recorded`;
        throw new HqLedgerError(
          "rejected",
          `the card's waivers changed ${times}; run devd review again`,
        );
      }
      waivers = await ledger.findingWaiversForCard(r.row(settled, 0).card_id);
      settled = r.settleAgain(waivers);
    }
  }
}

/** The change reader of the review: the injected one, or the real git read. */
function changeReader(deps: ReviewDeps): typeof readChange {
  return deps.readChange ?? readChange;
}

/**
 * Refuses a call that would repeat the last FAIL round: the same base and tree, and no finding
 * reply or waiver newer than that round.
 */
async function sameTreeRefusal(
  ledger: ReviewLedger,
  card: string,
  baseCommit: string,
  headTree: string,
): Promise<Extract<ReviewRefusal, { kind: "same-tree" }> | null> {
  const last = (await ledger.reviewVerdictsForCard(card)).at(-1);
  if (last === undefined || last.verdict !== "FAIL") return null;
  if (last.base_commit !== baseCommit || last.head_tree !== headTree) return null;
  const replies = await ledger.findingRepliesForCard(card);
  const waivers = await ledger.findingWaiversForCard(card);
  if (replies.some((r) => r.at > last.at) || waivers.some((w) => w.at > last.at)) return null;
  return { kind: "same-tree", round: last.round };
}

/** The refusal for a change with no PASS verify, or one that repeats the last FAIL round. */
async function earlyRefusal(a: {
  readonly store: Store;
  readonly ledger: ReviewLedger;
  readonly card: string;
  readonly change: Pick<Change, "baseCommit" | "headTree" | "parts">;
}): Promise<ReviewRefusal | null> {
  const { baseCommit, headTree } = a.change;
  // Each repo has its own verify result; one repo's PASS never counts for another.
  // A repo that landed and holds its landed tree has nothing left to verify.
  const owed = a.change.parts?.filter((p) => !p.landed).map((p) => ({ ...p, repoKey: p.key })) ?? [
    { baseCommit, headTree, repoKey: undefined },
  ];
  for (const p of owed) {
    const verified = a.store.getVerification(
      CardId.parse(a.card),
      p.baseCommit,
      p.headTree,
      "static",
      p.repoKey ?? "",
    );
    if (verified === null || !verified.passed)
      return {
        kind: "no-verify-pass",
        baseCommit: p.baseCommit,
        headTree: p.headTree,
        ...(p.repoKey === undefined ? {} : { repoKey: p.repoKey }),
      };
  }
  return sameTreeRefusal(a.ledger, a.card, baseCommit, headTree);
}

/** The delta base of a round at `base`: the tree of the card's latest round at that base. */
const deltaBaseOf = (rows: readonly ReviewVerdictRow[]) => (base: string) =>
  rows
    .filter((r) => r.base_commit === base)
    .sort((a, b) => a.id - b.id)
    .at(-1)?.head_tree ?? null;

/** The paths a review looks at: the delta's in a delta review, else the branch diff's. */
const reviewedPaths = (change: Change): string[] =>
  change.delta ? [...change.delta.paths] : changedPaths(change.diff);

const deltaLog = (change: Change) => ({
  delta: Boolean(change.delta),
  delta_base: change.delta?.base ?? null,
});

/** Reads the change, with the delta base of the card's latest round at the same base commit. */
async function readReviewChange(
  req: ReviewRequest,
  deps: ReviewDeps,
  ledger: ReviewLedger,
  runDeps: RunDeps,
): Promise<Result<Change, ReviewError>> {
  // A card of several repositories always gets a full review of the union.
  if (req.key !== undefined) {
    const all = await readChanges(req.key, runDeps);
    return all.ok ? all : err({ kind: "change", error: all.error });
  }
  const earlier = await ledger.reviewVerdictsForCard(req.card);
  const read = await changeReader(deps)(req.repo, req.baseBranch, runDeps, deltaBaseOf(earlier));
  return read.ok ? read : err({ kind: "change", error: read.error });
}

const settlingOf = (
  history: Awaited<ReturnType<typeof readHistory>>,
  change: Change,
): Pick<SettleInput, "decided" | "criteria" | "prior" | "changedPaths" | "delta"> => ({
  decided: history.decided,
  criteria: history.criteria,
  prior: history.prior,
  changedPaths: reviewedPaths(change),
  delta: change.delta ?? null,
});

/**
 * Logs a delta fallback, and gives a delta review the files it inlines: the files of the
 * delta, the files that findings cite and the extra files, so that each extra file can be read.
 */
async function prepareChange(
  read: Change,
  cited: readonly string[],
  req: ReviewRequest,
  runDeps: RunDeps,
  events: EventSink,
  round: number,
): Promise<Result<Change, ReviewError>> {
  if (read.deltaFallback !== undefined) {
    await events.append("review.delta-fallback", {
      card: req.card,
      round,
      reason: read.deltaFallback,
    });
  }
  if (read.delta == null) return ok(read);
  const inlined = await inlineDelta(req.repo, read, cited, runDeps);
  if (!inlined.ok) return err({ kind: "change", error: inlined.error });
  return ok({ ...read, ...inlined.value });
}

/** The stored verify note of the change. A note is one repo's result, so a union has none. */
const verifyNote = (deps: ReviewDeps, card: string, change: Change) =>
  change.parts === undefined
    ? deps.verifyResults.find(card, change.baseCommit, change.headTree)
    : null;

/**
 * The prepared change and its prompt within PROMPT_LIMIT, or why it has none: the change
 * failed, or the refusal of a change whose prompt is
 * over the limit with no file inlined. The reviewer is then not called.
 */
function promptFor(
  deps: ReviewDeps,
  id: string,
  card: ReviewCard,
  prepared: Result<Change, ReviewError>,
  history: Awaited<ReturnType<typeof readHistory>> & { readonly extras: readonly ExtraFile[] },
): Result<{ readonly change: Change; readonly prompt: BuiltPrompt }, ReviewError> {
  if (!prepared.ok) return prepared;
  const change = prepared.value;
  const input = {
    card,
    change,
    verify: verifyNote(deps, id, change),
    ...history,
    rehearsal: deps.rehearsalNotes,
  };
  const prompt = gateReadsCheckout(deps.reviewer) ? checkoutPrompt(input) : budgetPrompt(input);
  if (prompt.text.length <= PROMPT_LIMIT) return ok({ change, prompt });
  return err({ kind: "prompt-too-large", chars: prompt.text.length, limit: PROMPT_LIMIT });
}

/**
 * Asks the arbiter about the findings of the first settlement, and returns what applies its
 * answers to a settlement. Every settlement of this answer gets the same answers; the arbiter
 * is not asked again.
 */
async function judge(
  arbiter: Arbiter | undefined,
  answered: Answered,
  first: Normalized,
  a: Pick<Parameters<typeof arbitrate>[0], "change" | "clock" | "events" | "logged"> & {
    readonly history: Awaited<ReturnType<typeof readHistory>>;
  },
): Promise<((n: Normalized) => Normalized) | { readonly limited: string }> {
  const { history, ...run } = a;
  let marks = new Map<string, ArbiterMark>();
  try {
    if (arbiter !== undefined)
      marks = await arbitrate({
        ...run,
        arbiter,
        answered,
        criteria: history.criteria,
        replies: history.replies,
        rows: history.rows,
        prior: history.prior,
        findings: first.verdict.findings,
      });
  } catch (e) {
    if (e instanceof ArbiterLimited) return { limited: e.message };
    throw e;
  }
  return (n) => {
    const findings = applyArbiter(n.verdict.findings, marks);
    return { ...n, verdict: { verdict: verdictOf(findings), findings } };
  };
}

/** The prepared change, its prompt, the reviewer's reply and how long the call took. */
type Called = {
  readonly change: Change;
  readonly prompt: BuiltPrompt;
  readonly res: Awaited<ReturnType<Reviewer["review"]>>;
  readonly durationMs: number;
};

/**
 * The reviewer's call on the built prompt. A reviewer that reads a checkout gets a new one of
 * the reviewed commit, removed after the call however it ends; a failed checkout is a change
 * error and the reviewer is not called.
 */
async function callReviewer(
  deps: ReviewDeps,
  repo: string,
  built: Result<{ readonly change: Change; readonly prompt: BuiltPrompt }, ReviewError>,
  runDeps: RunDeps,
): Promise<Result<Called, ReviewError>> {
  if (!built.ok) return built;
  const { change, prompt } = built.value;
  const { clock, reviewer } = deps;
  if (!gateReadsCheckout(reviewer)) {
    const started = clock.now();
    const res = await reviewer.review(prompt.text, { schema: VERDICT_SCHEMA });
    return ok({ change, prompt, res, durationMs: clock.now() - started });
  }
  const made = await (deps.makeCheckout ?? makeCheckout)(repo, change, runDeps);
  if (!made.ok) return err({ kind: "change", error: made.error });
  try {
    const started = clock.now();
    const checkout = made.value.dir;
    const res = await reviewer.review(prompt.text, { schema: VERDICT_SCHEMA, checkout });
    return ok({ change, prompt, res, durationMs: clock.now() - started });
  } finally {
    made.value.remove();
  }
}

/** Counts one attempt that ended with no valid verdict, and logs the call. */
async function noVerdict(a: {
  readonly ledger: ReviewLedger;
  readonly events: EventSink;
  readonly card: string;
  readonly logged: Record<string, unknown>;
  readonly reason: string;
}): Promise<Result<ReviewOutcome, ReviewError>> {
  await a.ledger.recordNoVerdictAttempt(a.card);
  await a.events.append("review.call", { ...a.logged, outcome: "no-verdict", reason: a.reason });
  const attempt = (await a.ledger.reviewBudget(a.card)).no_verdict_attempts;
  return ok({ kind: "no-verdict", attempt, limit: NO_VERDICT_LIMIT, reason: a.reason });
}

/** The refusal of the allowance, or else the early refusal of the change; null when none. */
async function refusalOf(
  refusal: ReviewRefusal | null,
  early: Parameters<typeof earlyRefusal>[0],
): Promise<ReviewRefusal | null> {
  return refusal ?? (await earlyRefusal(early));
}

/** Why the reviewer call met a usage limit; null when it did not. */
function limitReasonOf(res: Parameters<typeof answerOf>[0]): string | null {
  return !res.ok && isRateLimited(res.error) ? describeReviewerError(res.error) : null;
}

/** The review itself, with the card's lock held. */
async function reviewLocked(
  req: ReviewRequest,
  deps: ReviewDeps,
): Promise<Result<ReviewOutcome, ReviewError>> {
  const { store, clock } = deps;
  const ledger: ReviewLedger = deps.ledger ?? store;
  const events = deps.events ?? localSink(store);
  const runDeps = { clock, logger: deps.logger };
  const read = await readReviewChange(req, deps, ledger, runDeps);
  if (!read.ok) return read;
  const { baseCommit, headTree } = read.value;
  const { refusal, budget, used, cap } = await allowanceFor(ledger, req.card, baseCommit);
  const early = await refusalOf(refusal, { store, ledger, card: req.card, change: read.value });
  if (early !== null) {
    await events.append("review.refused", { card: req.card, reason: early.kind });
    return ok({ kind: "refused", refusal: early });
  }
  const input = await readReviewInput(deps, req.card);
  if (!input.ok) return err({ kind: "card", detail: input.error });
  const { card, criteria } = input.value;
  const extras = extraFilesOfChange(read.value, card.description);
  const extraRefusal = extraFileRefusal(extras, read.value);
  if (extraRefusal !== null) return refuseExtras(events, req.card, extraRefusal);
  const history = await readHistory(ledger, req.card, card.description, criteria);
  const prepared = await prepareChange(
    read.value,
    [...citedFiles(history.prior), ...extras.map((e) => e.path)],
    req,
    runDeps,
    events,
    used + 1,
  );
  const built = promptFor(deps, req.card, card, prepared, { ...history, extras });
  const called = await callReviewer(deps, req.repo, built, runDeps);
  if (!called.ok) return called;
  const { change, prompt, res, durationMs } = called.value;
  const ctx = {
    card: req.card,
    criteria: history.criteria.map((c) => c.id),
    decided: history.decided.map((d) => d.id),
    prior: history.prior,
    round: history.round,
  };
  const settling = {
    ...settlingOf(history, change),
    extraFiles: extras.map((e) => e.path),
  };
  const round = used + 1;
  const answer = answerOf(res);
  const given: Verdict = "verdict" in answer ? answer.verdict : { findings: [] };
  const parsed = "verdict" in answer ? lineage(given, ctx, settling) : answer;
  const usage = usageOf(res);
  const logged = {
    card: req.card,
    round,
    base_commit: baseCommit,
    head_tree: headTree,
    duration_ms: durationMs,
    ...answeredBy(res, deps.reviewer),
    paths: [...settling.changedPaths],
    ...extraLog(extras),
    ...deltaLog(change),
    prompt_chars: prompt.text.length,
    budget_omitted: prompt.budgetOmitted,
    unbudgeted_chars: prompt.unbudgetedChars,
    ...usage,
    tool_calls: toolCallsOf(res),
  };
  const held = limitReasonOf(res);
  if (held !== null) {
    await events.append("review.call", { ...logged, outcome: "rate-limited", reason: held });
    return ok({ kind: "rate-limited", reason: held });
  }
  if ("invalid" in parsed) {
    const reason = res.ok ? `invalid verdict: ${parsed.invalid}` : parsed.invalid;
    return noVerdict({ ledger, events, card: req.card, logged, reason });
  }
  const judged = await judge(deps.arbiter, answeredOf(res), parsed, {
    history,
    change,
    clock,
    events,
    logged: {
      card: req.card,
      review: history.round,
      budget_round: round,
      base_commit: baseCommit,
      head_tree: headTree,
    },
  });
  if (typeof judged !== "function") {
    // The arbiter met a usage limit: no row, no round; the review runs again after the hold.
    await events.append("review.call", {
      ...logged,
      outcome: "rate-limited",
      reason: judged.limited,
    });
    return ok({ kind: "rate-limited", reason: judged.limited });
  }
  const settled = await recordSettled(ledger, {
    first: judged(parsed),
    waivers: history.waivers,
    settleAgain: (waivers) => {
      const prior = priorFindings(history.rows, waivers, history.replies, history.decided);
      return judged(lineage(given, { ...ctx, prior }, { ...settling, prior }));
    },
    row: (n, waivers_seen) => ({
      card_id: req.card,
      base_commit: baseCommit,
      head_tree: headTree,
      round,
      verdict: n.verdict.verdict,
      findings: JSON.stringify(n.verdict.findings),
      rebase_review: budget === "rebase",
      call: callOf(res, deps.reviewer.model),
      waivers_seen,
    }),
  });
  const { verdict } = settled;
  for (const e of settled.events) await events.append(e.kind, e.data);
  await events.append("review.call", { ...logged, budget, outcome: verdict.verdict });
  return ok({ kind: "verdict", budget, round, cap, baseCommit, headTree, verdict });
}
