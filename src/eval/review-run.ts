import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Clock } from "../core/clock.ts";
import type { ReviewTool } from "../core/config.ts";
import { devdTemp, pidOwner } from "../core/devd-temp.ts";
import type { Logger } from "../core/log.ts";
import { err, ok, type Result } from "../core/result.ts";
import { HARD_CAP, type ReviewHistory, Store } from "../core/store.ts";
import { VERSION } from "../core/version.ts";
import type { Arbiter } from "../gates/review/arbiter.ts";
import { allowanceFor, describeReviewError, runReview } from "../gates/review/gate.ts";
import {
  describeReviewerError,
  isRateLimited,
  type Reviewer,
  type ReviewerError,
  type ReviewerReply,
  type ReviewOptions,
} from "../gates/review/reviewer.ts";
import { storedVerifyResults } from "../gates/review/verify-results.ts";
import { type ClaudeReading, type EvalGuard, isRefused, type Stop } from "./guard.ts";
import type { RecordFinding, ReviewCase, ReviewRecord } from "./review.ts";
import { reviewRecords } from "./review.ts";
import { borrowingRepo, type GitDeps, gitIn, plantedTree } from "./review-repo.ts";

/** How long a trial waits after each rate limit before it calls again; the last one repeats. */
const RATE_LIMIT_WAITS_MS: readonly number[] = [15_000, 30_000, 60_000];
/** The default wall-clock limit of one trial. */
export const TRIAL_LIMIT_MS = 200_000;
/** The default largest prompt a trial sends, in characters. */
export const MAX_PROMPT_CHARS = 400_000;

/** The guard of a trial's calls, the tool they use, and whether the run stopped one. */
type Guarded = {
  readonly guard: EvalGuard;
  readonly tool: ReviewTool;
  readonly state: { stopped: Stop | null };
};

/** The ledger reading of a reviewer call: its reported cost and tokens; none without a cost. */
function readingOf(res: Result<ReviewerReply, ReviewerError>): ClaudeReading {
  const v = res.ok ? res.value : res.error;
  if (v.cost_usd === undefined) return null;
  const u = v.usage;
  return {
    cost_usd: v.cost_usd,
    tokens:
      u === null
        ? null
        : {
            input: u.input_tokens,
            cache_read: u.cache_read_tokens,
            cache_write: u.cache_creation_tokens,
            output: u.output_tokens,
          },
  };
}

/**
 * One reviewer call through the run's guard: a claude call is capped and charged, a codex call
 * is shaped. No call is made once the run has stopped; the trial then records the stop.
 */
async function guardedCall(
  inner: Reviewer,
  prompt: string,
  options: ReviewOptions,
  g: Guarded,
): Promise<Result<ReviewerReply, ReviewerError>> {
  const stop = (why: Stop): Result<ReviewerReply, ReviewerError> => {
    g.state.stopped = why;
    return err({ kind: "process-failed", detail: `the eval run stopped: ${why}`, usage: null });
  };
  if (g.tool === "codex") {
    const shape = g.guard.codex();
    if (shape === null) return stop(g.guard.stopped ?? "time");
    return inner.review(prompt, { ...options, shape });
  }
  const res = await g.guard.claude(
    (shape, limit) =>
      inner.review(prompt, { ...options, timeoutMs: limit(options.timeoutMs ?? 1), shape }),
    readingOf,
  );
  return isRefused(res) ? stop(res.refused) : res;
}

/**
 * A trial's reviewer: the real one with two checks in front. A prompt over `maxChars` is
 * refused before any call, and no call is made when the trial has no time left; else the call
 * gets the time left as its limit and goes through the run's guard. It keeps the last call's
 * result, so a trial can tell a process failure from an answer that had no valid verdict.
 */
class CappedReviewer implements Reviewer {
  readonly model: string;
  readonly readsCheckout: boolean;
  readonly #inner: Reviewer;
  readonly #maxChars: number;
  readonly #timeLeft: () => number;
  readonly #guarded: Guarded;
  capped: number | null = null;
  outOfTime = false;
  last: Result<ReviewerReply, ReviewerError> | null = null;

  constructor(inner: Reviewer, maxChars: number, timeLeft: () => number, guarded: Guarded) {
    this.#inner = inner;
    this.model = inner.model;
    this.readsCheckout = inner.readsCheckout;
    this.#maxChars = maxChars;
    this.#timeLeft = timeLeft;
    this.#guarded = guarded;
  }

  async review(
    prompt: string,
    options?: ReviewOptions,
  ): Promise<Result<ReviewerReply, ReviewerError>> {
    if (prompt.length > this.#maxChars) {
      this.capped = prompt.length;
      return err({ kind: "process-failed", detail: "the prompt is over the cap", usage: null });
    }
    const left = this.#timeLeft();
    if (left <= 0) {
      this.outOfTime = true;
      return err({ kind: "process-failed", detail: "the trial limit is reached", usage: null });
    }
    this.last = await guardedCall(
      this.#inner,
      prompt,
      { ...options, timeoutMs: left },
      this.#guarded,
    );
    return this.last;
  }
}

/**
 * Writes the case's store rows into `store`: the budget row with no no-verdict attempts and
 * with a `rebased_at` later than the round cleared, and, for a planted case, the verification
 * rows copied to the planted tree. When the round would be refused for its cap, the cap is
 * raised to the round, so the cap reaches neither the prompt nor settle.
 */
export async function restoreCase(
  store: Store,
  c: ReviewCase,
  tree: string,
): Promise<Result<void, string>> {
  const budget = c.restore.review_budget;
  const history: ReviewHistory = {
    ...c.restore,
    review_budget:
      budget === null
        ? null
        : {
            ...budget,
            no_verdict_attempts: 0,
            rebased_at:
              budget.rebased_at !== null && budget.rebased_at > c.round_at
                ? null
                : budget.rebased_at,
          },
    verifications:
      c.kind === "planted"
        ? [
            ...c.restore.verifications,
            ...c.restore.verifications.map((v) => ({ ...v, tree_id: tree })),
          ]
        : c.restore.verifications,
  };
  const restored = store.restoreReviewHistory(c.card.id, history);
  if (!restored.ok) return restored;
  const allowed = await allowanceFor(store, c.card.id, c.base_commit);
  const kind = allowed.refusal?.kind;
  if (kind === "cap-reached" || kind === "rebase-cap-reached") {
    const round = Math.min(allowed.used + 1, HARD_CAP);
    store.addReviewCap(c.card.id, allowed.budget === "rebase" ? "rebase" : "fix", round);
  }
  return ok(undefined);
}

/** The reviewed tree of a trial in the scratch repository: the case's, or the planted one. */
async function prepareRepo(
  c: ReviewCase,
  dir: string,
  deps: GitDeps,
): Promise<Result<string, string>> {
  const made = await borrowingRepo(c.repo, dir, deps);
  if (!made.ok) return made;
  const tree =
    c.defect === undefined ? ok(c.head_tree) : await plantedTree(dir, c.head_tree, c.defect, deps);
  if (!tree.ok) return tree;
  const main = await gitIn(dir, ["update-ref", "refs/heads/main", c.base_commit], deps);
  if (!main.ok) return main;
  const commit = await gitIn(
    dir,
    [
      "-c",
      "user.name=devd eval",
      "-c",
      "user.email=eval@devd.invalid",
      "commit-tree",
      tree.value,
      "-p",
      c.base_commit,
      "-m",
      "review eval",
    ],
    deps,
  );
  if (!commit.ok) return commit;
  const head = await gitIn(dir, ["update-ref", "refs/heads/eval", commit.value], deps);
  if (!head.ok) return head;
  const sym = await gitIn(dir, ["symbolic-ref", "HEAD", "refs/heads/eval"], deps);
  return sym.ok ? tree : sym;
}

const CallEvent = z.looseObject({
  duration_ms: z.number().int().nonnegative().nullable().catch(null),
  input_tokens: z.number().int().nonnegative().nullable().catch(null),
  cache_read_tokens: z.number().int().nonnegative().nullable().catch(null),
  cache_creation_tokens: z.number().int().nonnegative().nullable().catch(null),
  output_tokens: z.number().int().nonnegative().nullable().catch(null),
  prompt_chars: z.number().int().nonnegative().nullable().catch(null),
  tool_calls: z.number().int().nonnegative().nullable().catch(null),
});

const noCall = {
  duration_ms: null,
  input_tokens: null,
  cache_read_tokens: null,
  cache_creation_tokens: null,
  output_tokens: null,
  prompt_chars: null,
  tool_calls: null,
};

/** The numbers of the last `review.call` event of the scratch store. */
function callNumbers(store: Store) {
  const last = store.eventsOfKind("review.call").at(-1);
  if (last === undefined) return noCall;
  const e = CallEvent.parse(last.data);
  return {
    duration_ms: e.duration_ms,
    input_tokens: e.input_tokens,
    cache_read_tokens: e.cache_read_tokens,
    cache_creation_tokens: e.cache_creation_tokens,
    output_tokens: e.output_tokens,
    prompt_chars: e.prompt_chars,
    tool_calls: e.tool_calls,
  };
}

/** What a trial needs besides its case. */
type TrialContext = {
  readonly set: string;
  readonly arm: "old" | "new";
  readonly tool: ReviewTool;
  readonly reviewer: Reviewer;
  /** The arbiter `devd review` uses for the same review tool. */
  readonly arbiter: Arbiter;
  readonly maxPromptChars: number;
  /** The wall-clock limit of one trial, from its start; the run's deadline cuts it. */
  readonly trialLimitMs: number;
  /** The run's ledger and deadline: trials run one at a time, and every call goes through it. */
  readonly guard: EvalGuard;
  readonly clock: Clock;
  readonly logger: Logger;
};

type Outcome = Pick<ReviewRecord, "outcome" | "findings"> & { readonly error?: string };

const failed = (error: string): Outcome => ({ outcome: "error", error, findings: [] });

/**
 * A call with no verdict: the prompt cap, no time left, a process failure, a timeout after a
 * rate-limit wait shortened the call, or else the reviewer's own no-verdict (a timeout too).
 */
function noVerdictOutcome(reviewer: CappedReviewer, maxChars: number, waited: boolean): Outcome {
  if (reviewer.capped !== null)
    return failed(
      `the prompt is ${reviewer.capped} characters, over --max-prompt-chars ${maxChars}`,
    );
  if (reviewer.outOfTime) return failed("the trial limit is reached before the review call");
  const last = reviewer.last;
  if (last !== null && !last.ok && last.error.kind === "timed-out" && waited)
    return failed(`rate limited: the review timed out after a rate-limit wait`);
  if (last !== null && !last.ok && isProcessError(last.error))
    return failed(describeReviewerError(last.error));
  return { outcome: "no-verdict", findings: [] };
}

/**
 * Waits after the `n`th rate limit of a trial (from 0; the last wait repeats). False when the
 * call cannot be made again: the wait would not end before the trial limit, or no time is left
 * once it ended. The caller then makes the trial an error, as the rate limit used its time.
 */
async function waitToRetry(n: number, clock: Clock, timeLeft: () => number): Promise<boolean> {
  const wait = RATE_LIMIT_WAITS_MS[Math.min(n, RATE_LIMIT_WAITS_MS.length - 1)] ?? 0;
  if (wait >= timeLeft()) return false;
  await clock.sleep(wait);
  return timeLeft() > 0;
}

/**
 * The trial's arbiter reviewer. Each call gets the trial's time left. A rate-limited call is
 * made again after the same waits as the review, while the wait ends within the trial limit.
 * When the limit runs out first, or a call times out after such a wait, `rateLimited` is set:
 * the trial is then an error, so a rate limit never turns into a missing arbiter answer.
 */
class ArbiterReviewer implements Reviewer {
  readonly model: string;
  readonly readsCheckout: boolean;
  readonly #inner: CappedReviewer;
  readonly #clock: Clock;
  readonly #timeLeft: () => number;
  readonly #state: { rateLimited: string | null };

  constructor(
    inner: Reviewer,
    clock: Clock,
    timeLeft: () => number,
    state: { rateLimited: string | null },
    guarded: Guarded,
  ) {
    this.#inner = new CappedReviewer(inner, Number.POSITIVE_INFINITY, timeLeft, guarded);
    this.model = inner.model;
    this.readsCheckout = inner.readsCheckout;
    this.#clock = clock;
    this.#timeLeft = timeLeft;
    this.#state = state;
  }

  async review(
    prompt: string,
    options?: ReviewOptions,
  ): Promise<Result<ReviewerReply, ReviewerError>> {
    for (let waits = 0; ; waits++) {
      const res = await this.#inner.review(prompt, options);
      if (res.ok) return res;
      if (waits > 0 && (res.error.kind === "timed-out" || this.#inner.outOfTime)) {
        this.#state.rateLimited = "an arbiter call ran out of time after a rate-limit wait";
        return res;
      }
      if (!isRateLimited(res.error)) return res;
      if (!(await waitToRetry(waits, this.#clock, this.#timeLeft))) {
        this.#state.rateLimited = `an arbiter call was rate limited ${waits + 1} times, past the trial limit`;
        return res;
      }
    }
  }
}

/** The trial's arbiter: the production one, whose calls go through `ArbiterReviewer`. */
const timedArbiter = (
  arbiter: Arbiter,
  clock: Clock,
  timeLeft: () => number,
  state: { rateLimited: string | null },
  guarded: Guarded,
): Arbiter => ({
  ...arbiter,
  reviewer: () => new ArbiterReviewer(arbiter.reviewer(), clock, timeLeft, state, guarded),
});

/** The error of a review round: the run stopped, the review failed, or an arbiter was rate limited. */
function trialEnd(
  res: Awaited<ReturnType<typeof runReview>>,
  stopped: Stop | null,
  rateLimited: string | null,
): Outcome | null {
  if (stopped !== null) return failed(`the eval run stopped: ${stopped}`);
  if (!res.ok) return failed(describeReviewError(res.error));
  if (rateLimited !== null) return failed(`rate limited: ${rateLimited}`);
  return null;
}

/**
 * The review of one trial on the restored scratch store. A rate-limited call is made again
 * after a wait, while the wait ends within the trial limit.
 */
async function reviewOn(
  c: ReviewCase,
  dir: string,
  store: Store,
  ctx: TrialContext,
  deadline: number,
): Promise<Outcome> {
  const timeLeft = () => deadline - ctx.clock.now();
  const state: { stopped: Stop | null } = { stopped: null };
  const reviewer = new CappedReviewer(ctx.reviewer, ctx.maxPromptChars, timeLeft, {
    guard: ctx.guard,
    tool: ctx.tool,
    state,
  });
  const arbiterGuard: Guarded = { guard: ctx.guard, tool: ctx.arbiter.tool, state };
  const arbiterState: { rateLimited: string | null } = { rateLimited: null };
  for (let waits = 0; ; waits++) {
    const res = await runReview(
      { card: c.card.id, repo: join(dir, "repo"), baseBranch: "main" },
      {
        store,
        clock: ctx.clock,
        logger: ctx.logger,
        reviewer,
        arbiter: timedArbiter(ctx.arbiter, ctx.clock, timeLeft, arbiterState, arbiterGuard),
        verifyResults: storedVerifyResults(store),
        lockDir: join(dir, "locks"),
        readCard: async () => ok(c.card),
      },
    );
    const end = trialEnd(res, state.stopped, arbiterState.rateLimited);
    if (end !== null) return end;
    if (!res.ok) return failed(describeReviewError(res.error));
    const o = res.value;
    if (o.kind === "rate-limited") {
      if (!(await waitToRetry(waits, ctx.clock, timeLeft)))
        return failed(`rate limited ${waits + 1} times, past the trial limit: ${o.reason}`);
      continue;
    }
    if (o.kind === "refused") return failed(`refused: ${o.refusal.kind}`);
    if (o.kind === "no-verdict") return noVerdictOutcome(reviewer, ctx.maxPromptChars, waits > 0);
    return { outcome: o.verdict.verdict, findings: o.verdict.findings.map(recordFinding) };
  }
}

/** One trial in `dir`: the scratch repository, the restored store and the review. */
async function trialIn(
  c: ReviewCase,
  dir: string,
  ctx: TrialContext,
): Promise<Outcome & ReturnType<typeof callNumbers>> {
  const deadline = Math.min(ctx.clock.now() + ctx.trialLimitMs, ctx.guard.deadline);
  const deps = { clock: ctx.clock, logger: ctx.logger, timeLeft: () => deadline - ctx.clock.now() };
  const tree = await prepareRepo(c, join(dir, "repo"), deps);
  if (!tree.ok) return { ...failed(tree.error), ...noCall };
  const opened = Store.openAt(join(dir, "devd.db"), undefined, ctx.clock);
  if (!opened.ok)
    return { ...failed(`cannot open the scratch store: ${opened.error.kind}`), ...noCall };
  const store = opened.value;
  try {
    const restored = await restoreCase(store, c, tree.value);
    if (!restored.ok) return { ...failed(restored.error), ...noCall };
    const outcome = await reviewOn(c, dir, store, ctx, deadline);
    return { ...outcome, ...callNumbers(store) };
  } finally {
    store.close();
  }
}

/**
 * A process failure is the run's error, not the reviewer's answer. A timeout is the reviewer's
 * no-verdict, as it is an unsuccessful attempt in production.
 */
const isProcessError = (e: ReviewerError): boolean =>
  e.kind === "process-failed" && e.forbidden === undefined;

const recordFinding = (f: {
  readonly id: string;
  readonly severity: RecordFinding["severity"];
  readonly file: string;
  readonly line: number;
  readonly also: readonly { readonly file: string; readonly line: number }[];
  readonly disposition: string;
  readonly prior_ref: string | null;
  readonly problem: string;
  readonly arbiter?: { readonly holds: boolean; readonly reason: string } | undefined;
}): RecordFinding => ({
  id: f.id,
  severity: f.severity,
  file: f.file,
  line: f.line,
  also: f.also.map((p) => ({ file: p.file, line: p.line })),
  disposition: f.disposition,
  prior_ref: f.prior_ref,
  problem: f.problem,
  arbiter: f.arbiter === undefined ? null : { holds: f.arbiter.holds, reason: f.arbiter.reason },
});

/** One trial of one case: the real review path on a scratch repository and store. */
async function runTrial(c: ReviewCase, trial: number, ctx: TrialContext): Promise<ReviewRecord> {
  const dir = devdTemp("review-eval", pidOwner());
  try {
    const { outcome, error, findings, ...n } = await trialIn(c, dir, ctx);
    return {
      set: ctx.set,
      case: c.name,
      kind: c.kind,
      trial,
      arm: ctx.arm,
      model: ctx.reviewer.model,
      tool: ctx.tool,
      devd_version: VERSION,
      outcome,
      ...(error === undefined ? {} : { error }),
      findings,
      ...n,
      ...ctx.guard.trialCost(),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The fields every record of one `--out` file shares. */
type RunField = "set" | "arm" | "model" | "tool" | "devd_version";
const RUN_FIELDS: readonly RunField[] = ["set", "arm", "model", "tool", "devd_version"];

/**
 * The records of an existing `--out` file that this run keeps: every non-error record, once
 * per (case, trial). Refused when a record was made by another run (set, arm, model, tool or
 * devd version).
 */
function keptRecords(
  path: string,
  run: Pick<ReviewRecord, RunField>,
): Result<ReviewRecord[], string> {
  if (!existsSync(path)) return ok([]);
  const read = reviewRecords(readFileSync(path, "utf8"));
  if (!read.ok) return err(`${path}: ${read.error}`);
  for (const r of read.value)
    for (const field of RUN_FIELDS)
      if (r[field] !== run[field])
        return err(
          `${path} holds a record whose ${field} is ${r[field]}, not ${run[field]}; use another --out`,
        );
  const seen = new Set<string>();
  return ok(
    read.value.filter((r) => {
      const key = `${r.case}\0${r.trial}`;
      if (r.outcome === "error" || seen.has(key)) return false;
      seen.add(key);
      return true;
    }),
  );
}

/** Writes the records to a temp file next to `path` and renames it over `path`. */
function writeRecords(path: string, records: readonly ReviewRecord[]): void {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, records.map((r) => `${JSON.stringify(r)}\n`).join(""));
  renameSync(temp, path);
}

/** Case order, then trial order. */
const byCaseThenTrial =
  (order: ReadonlyMap<string, number>) =>
  (a: ReviewRecord, b: ReviewRecord): number =>
    (order.get(a.case) ?? -1) - (order.get(b.case) ?? -1) ||
    a.case.localeCompare(b.case) ||
    a.trial - b.trial;

/**
 * Runs every (case, trial) of `cases` and trials 1 to `repeat` that `--out` has no kept record
 * for, one at a time through the guard, and rewrites `--out` after each finished trial with the
 * kept and finished records in case order, then trial order. Returns the records of this run's
 * trials, in that order. A trial the guard did not start has no record.
 */
export async function runArm(
  cases: readonly ReviewCase[],
  repeat: number,
  out: string,
  ctx: TrialContext,
  onRecord: (r: ReviewRecord) => void,
): Promise<Result<ReviewRecord[], string>> {
  const kept = keptRecords(out, {
    set: ctx.set,
    arm: ctx.arm,
    model: ctx.reviewer.model,
    tool: ctx.tool,
    devd_version: VERSION,
  });
  if (!kept.ok) return kept;
  const order = byCaseThenTrial(new Map(cases.map((c, i) => [c.name, i])));
  const all = [...kept.value];
  const has = new Set(all.map((r) => `${r.case}\0${r.trial}`));
  const pending: { readonly c: ReviewCase; readonly trial: number }[] = [];
  for (const c of cases)
    for (let trial = 1; trial <= repeat; trial++)
      if (!has.has(`${c.name}\0${trial}`)) pending.push({ c, trial });
  const ran = await ctx.guard.each(
    pending,
    (p) => `${p.c.name}:${p.trial}`,
    async ({ c, trial }) => {
      const record = await runTrial(c, trial, ctx);
      all.push(record);
      all.sort(order);
      writeRecords(out, all);
      onRecord(record);
      return record;
    },
  );
  if (ran.length === 0) writeRecords(out, all.sort(order));
  return ok(ran);
}
