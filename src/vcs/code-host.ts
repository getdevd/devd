import type { Clock } from "../core/clock.ts";
import type { Logger } from "../core/log.ts";
import type { Result } from "../core/result.ts";
import type { RunDeps } from "../core/run.ts";

/** A pull request as the host holds it now. The host is the authority on every field. */
export type PullRequest = {
  readonly number: number;
  readonly url: string;
  readonly state: "open" | "closed" | "merged";
  readonly headSha: string;
  readonly body: string;
  /** When the host merged it, epoch ms; null while it is not merged. */
  readonly mergedAt: number | null;
  /** The commit the host created on the base branch; null until the host reports it. */
  readonly mergeCommit: string | null;
  /** Files changed in the PR's diff. */
  readonly changedFiles: number;
  /** When the host created it, epoch ms. */
  readonly createdAt: number;
};

export type CheckState = "pending" | "success" | "failure";

/**
 * One CI result on one commit. A rerun is a new result with a greater `id`, so the latest
 * result of a name in one source is the one with the greatest `id`.
 */
export type CheckResult = {
  readonly source: "check-run" | "status";
  readonly id: number;
  readonly name: string;
  readonly state: CheckState;
  /** The id of the Actions job behind a check run, when the host names it; else `id` is used. */
  readonly jobId?: number;
  /** The commit the result was asked for, which is the commit the host reported it on. */
  readonly sha: string;
};

/** A read that could not be completed or understood. It never stands for "no rule". */
export type Unreadable = { readonly kind: "unreadable"; readonly detail: string };

/** A read that succeeded, with what it found. */
export type Read<T> = { readonly kind: "read"; readonly value: T } | Unreadable;

/** The PR as a merge decision needs it. `reviewDecision` is "" when GitHub reports none. */
export type PrState = {
  readonly headSha: string;
  readonly mergeStateStatus: string;
  readonly reviewDecision: string;
  readonly autoMerge: boolean;
  readonly state: "open" | "closed" | "merged";
  readonly mergedBy: string | null;
  readonly mergeCommit: string | null;
};

/** One rule the host applies to a branch. */
export type BranchRule = { readonly type: string; readonly parameters: unknown };

/** What branch protection demands before a merge. */
export type Protection = {
  readonly requiredChecks: readonly string[];
  readonly requiredReviews: number;
};

export type NewPullRequest = {
  readonly branch: string;
  readonly base: string;
  readonly title: string;
  readonly body: string;
};

export type MergeMessage = { readonly subject: string; readonly body: string };

export type CodeHostError = {
  readonly kind: "request-failed" | "bad-response" | "head-changed";
  readonly detail: string;
};

/**
 * The adapter for the repo's code host: open a PR, read its CI, merge it. GitHub
 * through `gh` is the only implementation in 1.5.
 */
export interface CodeHost {
  /** The newest PR whose head is `branch` that is open or merged; null when none is. */
  findPr(branch: string): Promise<Result<PullRequest | null, CodeHostError>>;
  openPr(pr: NewPullRequest): Promise<Result<PullRequest, CodeHostError>>;
  /** The PR's state for a merge decision. */
  prState(pr: number): Promise<Read<PrState>>;
  /**
   * Every check run and status the host holds for commit `sha`, ordered by source
   * (check runs first) then id. `unreadable` unless every page was read in full.
   */
  checksAt(sha: string): Promise<Read<CheckResult[]>>;
  /** The log of the job behind check run `id`. `unreadable` when the host gives none. */
  checkLog?(id: number): Promise<Read<string>>;
  /** Asks the host to run the job behind check run `id` again. */
  rerunCheck?(id: number): Promise<Result<null, CodeHostError>>;
  /** The rules that apply to `branch`; an empty list is a real answer. */
  branchRules(branch: string): Promise<Read<BranchRule[]>>;
  /** What protects `branch`; `none` only when the host says the branch is not protected. */
  branchProtection(branch: string): Promise<Read<Protection> | { readonly kind: "none" }>;
  /** Merges the PR only while its head is still `headSha`. */
  merge(
    pr: number,
    headSha: string,
    message: MergeMessage,
  ): Promise<Result<PullRequest, CodeHostError>>;
}

/** Builds the code host for the repo at `cwd`. Each call may take at most `timeoutMs()`. */
export type CodeHostFactory = (deps: {
  readonly clock: Clock;
  readonly logger: Logger;
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly timeoutMs: () => number;
  /** Runs `gh` in place of a child process (a test hook). */
  readonly runOverride?: RunDeps["runOverride"];
}) => CodeHost;
