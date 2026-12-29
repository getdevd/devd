import { createHash } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { storedRecords } from "../core/card-criteria.ts";
import type { Clock } from "../core/clock.ts";
import {
  describeConfigError,
  loadRepoConfig,
  type RepoConfig,
  repoConfigPath,
  teamsOf,
} from "../core/config.ts";
import { type Deadline, startDeadline } from "../core/deadline.ts";
import { type EventSink, localSink } from "../core/events.ts";
import { CardId, engineerName, storedKey } from "../core/ids.ts";
import { acquireLock, describeLockError } from "../core/locks.ts";
import type { Logger } from "../core/log.ts";
import { NONE, type Refusal, type RefusalEntry, refusal } from "../core/refusal.ts";
import { repairCardOf } from "../core/repair-records.ts";
import { err, ok, type Result } from "../core/result.ts";
import type {
  CardClass,
  CardRow,
  RepoLandingInput,
  RepoLandingRow,
  Store,
  VerificationRow,
  VerifyStage,
} from "../core/store.ts";
import { cardKeyOf, cardParts } from "../gates/review/card-key.ts";
import type { ChangePart } from "../gates/review/change.ts";
import { describeLedgerError, HqLedgerError, type ReviewLedger } from "../gates/review/gate.ts";
import type { Reviewer } from "../gates/review/reviewer.ts";
import { proofRefusal } from "../sessions/satisfied.ts";
import {
  baseRedPass,
  type Exec,
  execOf,
  holdText,
  type IncidentLedger,
  incidentId,
  localIncidents,
  repoWorld,
  runOnBase,
  verifyBaseRed,
  WHOLE_SUITE_CHECK,
} from "../tick/base-red.ts";
import { engineerReadHash, hashOf, parentMessageUnacked } from "../tick/card-rev.ts";
import { type CardAccess, type CardError, describeCardError } from "../trackers/cards.ts";
import { readCardText } from "../trackers/pending.ts";
import { type HqStages, moveStage } from "../trackers/stage.ts";
import type { CheckResult, CodeHost, CodeHostError, PullRequest } from "../vcs/code-host.ts";
import { type GitRunner, ShipGit, type VcsError } from "../vcs/git.ts";
import { CarryRecord, CLEAN_REBASE_FILE, mergeGuard } from "../verify/carry.ts";
import { failingIds, HELD_EVENT, VerifyResult } from "../verify/verify.ts";
import type { ChecksReadInput } from "./checks-records.ts";
import { type LandedLedger, localLedger } from "./ledger.ts";
import { findPrivateReference, type ScannedText, stripAttribution } from "./private-refs.ts";
import { judgeLanded, RUBRIC_VERSION } from "./quality-judge.ts";
import { unreadActionable } from "./unread.ts";

/**
 * The wall-clock budget of one `devd ship` call. One call returns within 90 s, with its
 * outcome stored and printed.
 */
export const SHIP_DEADLINE_MS = 90_000;

export type ShipOutcome =
  | { readonly kind: "rebased" }
  | { readonly kind: "pr-open"; readonly url: string }
  | { readonly kind: "ci-pending"; readonly waiting: readonly string[] }
  | { readonly kind: "merged" }
  /** A named hold, not a refusal: the card stands on a red base and waits for main to pass. */
  | { readonly kind: "held"; readonly reason: "main-red"; readonly detail: string }
  | { readonly kind: "refused"; readonly reason: string; readonly refusal: Refusal<ShipCode> };

export type ShipRequest = {
  readonly card: string;
  /** A directory in the card's worktree. */
  readonly cwd: string;
  /** The project's repo, for the card's row when it has none yet. */
  readonly repo: string;
  /** When configured, the checkout whose repository, or a clone of its origin, must own cwd. */
  readonly repositoryPath?: string;
  /** For a card of several repositories: the configured repo of each repo key. */
  readonly repos?: Readonly<Record<string, string>>;
  /** The configured key of `repo`, the same on each machine; unset for a project with one unnamed repo. */
  readonly repoKey?: string;
};

export type ShipDeps = {
  readonly store: Store;
  /** Where the review verdicts live; unset, the `store`. */
  readonly reviews?: ReviewLedger;
  /** Where verification ran, when the ship checkout is on another machine. */
  readonly verification?: (
    key: {
      readonly card: CardId;
      readonly base: string;
      readonly tree: string;
      readonly stage: VerifyStage;
      readonly repoKey: string;
    },
    timeoutMs: number,
  ) => Promise<Result<VerificationRow | null, string>>;
  /** Stable repository lock when the shipping checkout is disposable. */
  readonly repositoryLock?: string;
  /** Timestamps, and the deadline when `startDeadline` is built on it. */
  readonly clock: Clock;
  readonly logger: Logger;
  readonly git: GitRunner;
  readonly host: (at: { readonly cwd: string; readonly timeoutMs: () => number }) => CodeHost;
  /** The tracker with a key. Without one (inside a session), moves are queued, not made. */
  readonly tracker: CardAccess;
  /** Holds the per-repository ship lock. */
  readonly lockDir: string;
  readonly deadlineMs: number;
  /** One line to the person who runs the call, such as who holds the gate a push waits for. */
  readonly notice?: (line: string) => void;
  /**
   * Scores the landed diff after the merge. Advisory: unset, no score is made. The reviewer
   * is built inside the protected step, so a factory that throws stores an error score.
   */
  readonly judge?: { readonly model: string; readonly make: () => Reviewer };
  /** Where the landing facts live; unset, the local store. A worker passes HQ's. */
  readonly ledger?: LandedLedger;
  /** On a worker: the way to HQ's store for stage changes. Unset, the stage is stored locally. */
  readonly hqStages?: HqStages;
  /** Where `card.landed` and `ship.call` go; unset, the `store`. */
  readonly events?: EventSink;
  /**
   * On a worker: whether HQ holds an unacknowledged message from the Engineer's parent.
   * Unset on HQ, where the local store holds the messages.
   */
  readonly parentUnacked?: (timeoutMs: number) => Promise<Result<boolean, string>>;
  /** Starts the call's deadline; unset, it runs on real time. `devd ship` builds it on its clock. */
  readonly startDeadline?: (ms: number) => Deadline;
  /**
   * Set on a worker: the incidents of HQ. The hold reads them, and the machine runs no release
   * check of its own. Unset, the local store holds the incidents.
   */
  readonly incidents?: IncidentLedger;
  /**
   * What the release rule of a red base needs to run on this machine: the environment of the
   * checks and their time limit. Unset, an open incident is not tested before it holds a card.
   */
  readonly baseRed?: {
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly timeoutMs: number;
    /** Runs the commands of the check; unset, the real ones. A test passes a stand-in. */
    readonly exec?: Exec;
  };
};

/** Every reason a call refuses, as a stable code. */
export type ShipCode =
  | "busy"
  | "no-verify-pass"
  | "no-full-pass"
  | "no-review-pass"
  | "unread-message"
  | "empty"
  | "no-subject"
  | "private-reference"
  | "no-default-branch"
  | "rebase-conflict"
  | "git-failed"
  | "timed-out"
  | "push-rejected"
  | "gate-busy"
  | "check-failed"
  | "repo-config"
  | "detached-head"
  | "default-branch"
  | "dirty-worktree"
  | "tracker-failed"
  | "no-card-text"
  | "findPr-failed"
  | "openPr-failed"
  | "merge-failed"
  | "checks-failed"
  | "hq-failed";

const again = (at: { readonly card?: string }) => `devd ship ${at.card} again`;
const generic = (code: string): RefusalEntry => ({
  cause: `ship.${code}`,
  remedy: NONE,
  valid: "the cause named in the detail removed",
  next: (at) => `fix the cause named in the detail, then ${again(at)}`,
});
const onBranch: RefusalEntry["next"] = (at) =>
  `check out the card's branch, then devd ship ${at.card}`;

/** What is valid and what to run next, for each code. */
export const SHIP_REFUSALS: Readonly<Record<ShipCode, RefusalEntry>> = {
  "no-verify-pass": {
    cause: "ship.no-verify-pass",
    remedy: NONE,
    valid: "a PASS devd verify result for this base and tree",
    next: (at) => `run devd verify in this worktree, then ${again(at)}`,
  },
  "no-full-pass": {
    cause: "ship.no-full-pass",
    remedy: NONE,
    valid: "a PASS devd verify --full result for this base and tree",
    next: (at) => `run devd verify --full in this worktree, then ${again(at)}`,
  },
  "no-review-pass": {
    cause: "ship.no-review-pass",
    remedy: NONE,
    valid: "a PASS devd review for this base and tree",
    next: (at) => `run devd review --card ${at.card}, then ${again(at)}`,
  },
  "unread-message": {
    cause: "ship.unread-message",
    remedy: NONE,
    valid: "every actionable message to this card read and acked",
    next: (at) => `run devd inbox, ack and act on each message, then ${again(at)}`,
  },
  "dirty-worktree": {
    cause: "ship.dirty-worktree",
    remedy: NONE,
    valid: "a worktree with no uncommitted changes",
    next: (at) => `commit or drop the listed changes, run devd verify, then devd ship ${at.card}`,
  },
  "no-subject": {
    cause: "ship.no-subject",
    remedy: NONE,
    valid: "a commit subject that says what the change does",
    next: (at) => `reword the commit subject, run devd verify, then devd ship ${at.card}`,
  },
  "private-reference": {
    cause: "ship.private-reference",
    remedy: NONE,
    valid: "text with no provenance and no private id",
    next: (at) =>
      `reword the named line, amend the commit, run devd verify, then devd ship ${at.card}`,
  },
  "rebase-conflict": {
    cause: "ship.rebase-conflict",
    remedy: NONE,
    valid: "a branch that rebases cleanly onto the default branch",
    next: (at) =>
      `rebase the branch on the default branch by hand, fix the conflicts, run devd verify, then devd ship ${at.card}`,
  },
  "check-failed": {
    cause: "ship.check-failed",
    remedy: NONE,
    valid: "every required check passing",
    next: (at) => `fix the failing check, push, run devd verify, then devd ship ${at.card}`,
  },
  "timed-out": {
    cause: "ship.timed-out",
    remedy: NONE,
    valid: "an answer within the selected timeout",
    next: (at) =>
      `inspect the stalled command; for a slow required push hook, use devd ship ${at.card} --timeout <seconds> (at most 3600)`,
  },
  "push-rejected": {
    cause: "ship.push-rejected",
    remedy: NONE,
    valid: "a push the remote accepts",
    next: (at) => `call ${again(at)}; if it repeats, report the card as blocked to the TL`,
  },
  "default-branch": {
    cause: "ship.default-branch",
    remedy: NONE,
    valid: "a card branch, not the default branch",
    next: onBranch,
  },
  "detached-head": {
    cause: "ship.detached-head",
    remedy: NONE,
    valid: "a checked-out card branch",
    next: onBranch,
  },
  busy: generic("busy"),
  "gate-busy": generic("gate-busy"),
  empty: generic("empty"),
  "no-default-branch": generic("no-default-branch"),
  "git-failed": generic("git-failed"),
  "repo-config": generic("repo-config"),
  "tracker-failed": generic("tracker-failed"),
  "no-card-text": generic("no-card-text"),
  "findPr-failed": generic("findPr-failed"),
  "openPr-failed": generic("openPr-failed"),
  "merge-failed": generic("merge-failed"),
  "checks-failed": generic("checks-failed"),
  "hq-failed": generic("hq-failed"),
};

/** The one place a ship refusal is built. */
export const shipRefusal = (code: ShipCode, detail: string, card: string): Refusal<ShipCode> =>
  refusal(SHIP_REFUSALS, code, detail, { card });

type Step<T> = Result<T, Refusal<ShipCode>>;

const refuse = (card: string, code: ShipCode, detail: string): Step<never> =>
  err(shipRefusal(code, detail, card));

const SHORT = 12;
const short = (sha: string) => sha.slice(0, SHORT);

function fromVcs<T>(card: string, res: Result<T, VcsError>): Step<T> {
  if (res.ok) return res;
  const code = res.error.kind === "failed" ? "git-failed" : res.error.kind;
  return refuse(card, code, res.error.detail);
}

/** Everything a call works with once the worktree, its config and the card are known. */
type Ctx = {
  readonly req: ShipRequest;
  readonly deps: ShipDeps;
  readonly ledger: LandedLedger;
  readonly cardId: CardId;
  readonly deadline: Deadline;
  readonly git: ShipGit;
  readonly host: CodeHost;
  readonly config: RepoConfig;
  readonly branch: string;
  /** The card's text; `state` is null when it came from the saved text, not the tracker. */
  readonly card: {
    readonly title: string;
    readonly description: string;
    readonly state: string | null;
  };
};

/** What the fetch and rebase step needs from a call; `devd verify` builds it without a card text. */
type RebaseCtx = Pick<Ctx, "deadline" | "git" | "config"> & {
  readonly req: { readonly card: string };
  readonly deps: Pick<ShipDeps, "store" | "reviews" | "lockDir"> &
    Partial<Pick<ShipDeps, "clock" | "logger" | "verification" | "repositoryLock">>;
};

/** A ledger result as a step: a failed HQ call refuses with its text. */
function fromLedger<T>(card: string, res: Result<T, string>): Step<T> {
  return res.ok ? res : refuse(card, "hq-failed", res.error);
}

/** Waits for an outside call (tracker or code host) no longer than the deadline. */
async function within<T, E>(
  card: string,
  deadline: Deadline,
  what: string,
  work: () => Promise<Result<T, E>>,
  describe: (e: E) => string,
  code: ShipCode,
): Promise<Step<T>> {
  if (deadline.expired()) return refuse(card, "timed-out", `no time left for ${what}`);
  const res = await deadline.within(work());
  if (!res.done) return refuse(card, "timed-out", `${what} did not answer in time`);
  return res.value.ok ? res.value : refuse(card, code, describe(res.value.error));
}

const hostCall = <T>(
  ctx: Ctx,
  what: "findPr" | "openPr" | "merge",
  work: () => Promise<Result<T, CodeHostError>>,
) =>
  within(
    ctx.req.card,
    ctx.deadline,
    `the code host's ${what}`,
    work,
    (e) => e.detail,
    `${what}-failed`,
  );

/** Sets the card's stage and projects it; a failed projection stays for the next poll. */
async function moveTo(ctx: Ctx, state: "in_progress" | "in_review"): Promise<Step<void>> {
  const { tracker, store, clock } = ctx.deps;
  const moved = await within(
    ctx.req.card,
    ctx.deadline,
    "the tracker",
    async () => {
      const m = await moveStage({ store, clock }, tracker, ctx.req.card, state, "ship", {
        hq: ctx.deps.hqStages ?? null,
      });
      return typeof m.failure === "object" && m.failure !== null ? err(m.failure) : ok(m);
    },
    (e: CardError) => describeCardError(e),
    "tracker-failed",
  );
  return moved.ok ? ok(undefined) : moved;
}

function cardClass(files: number): CardClass {
  if (files <= 3) return "1-3";
  return files <= 10 ? "4-10" : "11+";
}

/** Stores the landing once; post-merge verification moves the card to done. */
async function landed(
  ctx: Ctx,
  mergeTime: number,
  files: number,
  landedCommit: string,
): Promise<Step<ShipOutcome>> {
  // Recorded per connection: the same card id can exist in two workspaces.
  const merged = fromLedger(
    ctx.req.card,
    await ctx.ledger.finishLanding({
      card_id: ctx.cardId,
      commit: landedCommit,
      repo: ctx.req.repo,
      merge_time: mergeTime,
      card_class: cardClass(files),
      connection: ctx.deps.tracker.name,
    }),
  );
  if (!merged.ok) return merged;
  const moved = await moveTo(ctx, "in_review");
  await judge(ctx, [{ key: "", git: ctx.git, commit: landedCommit }]);
  return moved.ok ? ok({ kind: "merged" }) : moved;
}

/**
 * Scores the landed commits once: one commit, or one per repo of a card of several
 * repositories, each diff under the name of its repo. The score never changes the ship result.
 */
async function judge(
  ctx: Ctx,
  landings: readonly { readonly key: string; readonly git: ShipGit; readonly commit: string }[],
): Promise<void> {
  const { judge: spec, store } = ctx.deps;
  if (spec === undefined) return;
  const failed = (error: string) =>
    store.recordQualityScore({
      card_id: ctx.req.card,
      scope: null,
      simplicity: null,
      test_quality: null,
      scope_reason: null,
      simplicity_reason: null,
      test_quality_reason: null,
      error,
      judge_model: spec.model,
      rubric_version: RUBRIC_VERSION,
    });
  try {
    if (store.qualityScore(ctx.req.card) !== null) return;
    const diffs: string[] = [];
    for (const { key, git, commit } of landings) {
      // A host-made merge commit may not exist here yet.
      await git.fetch();
      const diff = await git.diff(`${commit}^`, commit);
      if (!diff.ok) return failed(diff.error.detail);
      diffs.push(key === "" ? diff.value : `# Repository ${key}\n${diff.value}`);
    }
    const reviewer = spec.make();
    const cardText = `${ctx.card.title}\n\n${ctx.card.description}`;
    await judgeLanded(store, reviewer, { card: ctx.req.card, cardText, diff: diffs.join("\n") });
  } catch (cause) {
    try {
      failed(cause instanceof Error ? cause.message : String(cause));
    } catch {
      // Advisory: nothing here may change the ship result.
    }
  }
}

const eventsOf = (deps: Pick<ShipDeps, "store" | "events">): EventSink =>
  deps.events ?? localSink(deps.store);

const defaultRef = (ctx: RebaseCtx) => `refs/remotes/origin/${ctx.config.default_branch}`;

/** Takes the repository's ship lock, waiting no longer than the deadline allows. */
function withRepoLock<T>(ctx: RebaseCtx, work: () => Promise<Step<T>>): Promise<Step<T>> {
  return withShipLock(ctx, ctx.deps.repositoryLock ?? ctx.git.commonDir, work);
}

/** Takes the ship lock named by `what`, waiting no longer than the deadline allows. */
async function withShipLock<T>(
  ctx: RebaseCtx,
  what: string,
  work: () => Promise<Step<T>>,
): Promise<Step<T>> {
  mkdirSync(ctx.deps.lockDir, { recursive: true });
  const id = createHash("sha256").update(what).digest("hex").slice(0, 16);
  const lock = await acquireLock(
    join(ctx.deps.lockDir, `ship-${id}.lock`),
    { timeoutMs: Math.max(0, ctx.deadline.remainingMs() - 250), pollMs: 20 },
    { clock: ctx.deadline.clock },
  );
  if (!lock.ok) return refuse(ctx.req.card, "busy", describeLockError(lock.error));
  try {
    return await work();
  } finally {
    lock.value.release();
  }
}

/**
 * Direct mode only: whether the branch head is in the default branch. A landing recorded
 * for an earlier head must not stand for a later commit on a reopened card. The caller
 * has fetched and holds the repo lock.
 */
async function headInDefault(ctx: Ctx): Promise<Step<boolean>> {
  const head = fromVcs(ctx.req.card, await ctx.git.revParse("HEAD^{commit}"));
  if (!head.ok) return head;
  return fromVcs(ctx.req.card, await ctx.git.isAncestor(head.value, defaultRef(ctx)));
}

/**
 * The landed commit when a landing the ledger holds still covers the branch head, else null.
 * PR mode: the host's latest PR for the branch must be merged with the head as its head (a
 * squash merge does not put the head itself in the default branch); its merge commit is the
 * landed commit, null while the host has not reported a valid one. A missing PR proves nothing.
 * Direct mode: the head, which the fetched default branch holds.
 */
async function landingCoversHead(
  ctx: Ctx,
): Promise<Step<{ commit: string | null; head: string | null; pr?: number } | null>> {
  if (ctx.config.ship_mode === "pr") {
    const head = fromVcs(ctx.req.card, await ctx.git.revParse("HEAD^{commit}"));
    if (!head.ok) return head;
    const pr = await hostCall(ctx, "findPr", () => ctx.host.findPr(ctx.branch));
    if (!pr.ok) return pr;
    const merged = pr.value;
    if (merged?.state !== "merged" || merged.headSha !== head.value) return ok(null);
    const sha = merged.mergeCommit;
    return ok({
      commit: sha !== null && COMMIT_ID.test(sha) ? sha : null,
      head: head.value,
      pr: merged.number,
    });
  }
  return withRepoLock(ctx, async () => {
    const fetched = fromVcs(ctx.req.card, await ctx.git.fetch());
    if (!fetched.ok) return fetched;
    const head = fromVcs(ctx.req.card, await ctx.git.revParse("HEAD^{commit}"));
    if (!head.ok) return head;
    const inDefault = fromVcs(ctx.req.card, await ctx.git.isAncestor(head.value, defaultRef(ctx)));
    return inDefault.ok
      ? ok(inDefault.value ? { commit: head.value, head: null } : null)
      : inDefault;
  });
}

/**
 * A card that already landed in an earlier call: through a merged PR, or (direct) a
 * recorded landing commit that the default branch now contains.
 */
async function earlierLanding(
  ctx: Ctx,
): Promise<Step<{ landed: Step<ShipOutcome> | null; pr: PullRequest | null }>> {
  if (ctx.config.ship_mode === "pr") {
    const pr = await hostCall(ctx, "findPr", () => ctx.host.findPr(ctx.branch));
    if (!pr.ok) return pr;
    if (pr.value?.state !== "merged") return ok({ landed: null, pr: pr.value });
    const head = fromVcs(ctx.req.card, await ctx.git.revParse("HEAD^{commit}"));
    if (!head.ok) return head;
    // A merged PR of an earlier head does not cover a commit added since.
    if (pr.value.headSha !== head.value) return ok({ landed: null, pr: null });
    return ok({ landed: await landedPr(ctx, pr.value), pr: pr.value });
  }
  const recorded = fromLedger(ctx.req.card, await ctx.ledger.landingCommit(ctx.cardId));
  if (!recorded.ok) return recorded;
  const commit = recorded.value;
  if (commit === null) return ok({ landed: null, pr: null });
  const contained = await withRepoLock(ctx, async () => {
    const fetched = fromVcs(ctx.req.card, await ctx.git.fetch());
    if (!fetched.ok) return fetched;
    const recordedIn = fromVcs(ctx.req.card, await ctx.git.isAncestor(commit, defaultRef(ctx)));
    if (!recordedIn.ok || !recordedIn.value) return recordedIn;
    return headInDefault(ctx);
  });
  if (!contained.ok) return contained;
  if (!contained.value) return ok({ landed: null, pr: null });
  const files = fromVcs(ctx.req.card, await ctx.git.changedFiles(`${commit}^`, commit));
  if (!files.ok) return files;
  return ok({ landed: await landed(ctx, ctx.deps.clock.now(), files.value, commit), pr: null });
}

type Key = { readonly base: string; readonly head: string; readonly tree: string };

/** The key `devd verify` and `devd review` store their results under. */
async function currentKey(ctx: RebaseCtx): Promise<Step<Key>> {
  const remote = fromVcs(ctx.req.card, await ctx.git.resolve(defaultRef(ctx)));
  if (!remote.ok) return remote;
  const ref = remote.value === null ? `refs/heads/${ctx.config.default_branch}` : defaultRef(ctx);
  // HEAD is read once; the tree and the base come from that commit id, so a HEAD that
  // moves meanwhile cannot pair one commit with another commit's tree.
  const head = fromVcs(ctx.req.card, await ctx.git.revParse("HEAD^{commit}"));
  if (!head.ok) return head;
  const tree = fromVcs(ctx.req.card, await ctx.git.revParse(`${head.value}^{tree}`));
  if (!tree.ok) return tree;
  const base = fromVcs(ctx.req.card, await ctx.git.mergeBase(ref, head.value));
  if (!base.ok) return base;
  return ok({ base: base.value, head: head.value, tree: tree.value });
}

/** The ledger a call reads and writes the review verdicts in. */
const reviewsOf = (ctx: RebaseCtx): ReviewLedger => ctx.deps.reviews ?? ctx.deps.store;

/** A failed ledger call as a refusal; any other error is not ours and goes on. */
function ledgerRefusal(ctx: RebaseCtx, cause: unknown): Step<never> {
  if (cause instanceof HqLedgerError) {
    return refuse(ctx.req.card, "hq-failed", describeLedgerError(cause));
  }
  throw cause;
}

/**
 * A verify that skipped a step holds a carry record. The head to land must be the head
 * the record names, with the same patch id, and lint and the fix check must have passed.
 * A record that cannot be read refuses.
 */
/**
 * A result that ran every step is keyed by base and tree. In a repo that may skip steps,
 * the head to land is then the verified head, or the one commit a squash made of that tree.
 */
async function squashedHead(
  ctx: Ctx,
  key: Key,
  result: Readonly<Record<string, unknown>>,
): Promise<Step<void>> {
  const cfg = ctx.config.verify?.after_clean_rebase;
  if (cfg === undefined || (cfg.review === "run" && cfg.tests === "run")) return ok(undefined);
  if (result.head_commit === key.head) return ok(undefined);
  const commits = fromVcs(ctx.req.card, await ctx.git.commitsSince(key.base, key.head));
  if (!commits.ok) return commits;
  return commits.value.length === 1
    ? ok(undefined)
    : refuse(
        ctx.req.card,
        "no-verify-pass",
        "the head changed since the verified head and has no carry record; run devd verify",
      );
}

async function carryGuard(
  ctx: Ctx,
  key: Key,
  result: Readonly<Record<string, unknown>>,
): Promise<Step<void>> {
  if (result.carry === undefined || result.carry === null) return squashedHead(ctx, key, result);
  const parsed = CarryRecord.safeParse(result.carry);
  const id = fromVcs(ctx.req.card, await ctx.git.patchId(key.base, key.head));
  if (!id.ok) return id;
  const guard = mergeGuard({
    verifiedHead: "",
    prHead: key.head,
    patchId: id.value,
    carry: parsed.success ? parsed.data : null,
  });
  return guard.ok
    ? ok(undefined)
    : refuse(ctx.req.card, "no-verify-pass", `${guard.error}; run devd verify`);
}

/** One repo of the card at the ship gate: the key of its verify results. */
type OwedPart = {
  readonly base: string;
  readonly tree: string;
  readonly repoKey: string;
  /** True for the repo this ship runs in. */
  readonly own: boolean;
};

/** True when `path` is `dir` or is under it. */
function inDir(path: string, dir: string): boolean {
  try {
    const rel = relative(realpathSync(dir), realpathSync(path));
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  } catch {
    return false;
  }
}

const whereOf = (part: OwedPart): string =>
  `${part.repoKey === "" ? "" : `repo ${part.repoKey}, `}base ${short(part.base)} and tree ${short(part.tree)}`;

/**
 * What the gate reads: the key of the card's one review, and the verify key of every repo
 * of the card. A card of one repo has one part with no repo key, and the review key is `key`.
 */
async function owedOf(
  ctx: Ctx,
  key: Key,
): Promise<Step<{ review: { base: string; tree: string }; parts: OwedPart[] }>> {
  const all = await cardKeyOf(ctx.deps.store, ctx.req.card, {
    clock: ctx.deps.clock,
    logger: ctx.deps.logger,
  });
  if (!all.ok) return refuse(ctx.req.card, "no-verify-pass", all.error);
  if (all.value === null)
    return ok({ review: key, parts: [{ base: key.base, tree: key.tree, repoKey: "", own: true }] });
  const landedKeys = new Set(all.value.parts.filter((p) => p.landed).map((p) => p.key));
  const parts = all.value.parts.map((part) => ({
    base: part.baseCommit,
    tree: part.headTree,
    repoKey: part.key,
    own: inDir(ctx.req.cwd, part.repo),
  }));
  // The results read below are those of the recorded worktrees: this ship must run in one.
  const own = parts.find((part) => part.own);
  if (own === undefined || own.base !== key.base || own.tree !== key.tree) {
    return refuse(
      ctx.req.card,
      "no-verify-pass",
      `${ctx.req.cwd} is not at the base and tree of a recorded worktree of ${ctx.req.card}; run devd ship in the card's worktree`,
    );
  }
  // A repo that landed and still holds its landed tree has nothing left to verify: a verify
  // after its landing is stored at the new merge base, never at the landing's base.
  const owed = parts.filter((part) => !landedKeys.has(part.repoKey));
  return ok({ review: { base: all.value.baseCommit, tree: all.value.headTree }, parts: owed });
}

/** The PASS result of one stage for one repo of the card, or null. */
async function passedIn(
  ctx: Ctx,
  part: OwedPart,
  stage: VerifyStage,
): Promise<Step<VerificationRow | null>> {
  const { cardId: card, deps } = ctx;
  const { base, tree, repoKey } = part;
  const stored =
    deps.verification === undefined
      ? ok(deps.store.getVerification(card, base, tree, stage, repoKey))
      : await deps.verification({ card, base, tree, stage, repoKey }, ctx.deadline.remainingMs());
  const code = stage === "static" ? "no-verify-pass" : "no-full-pass";
  if (!stored.ok) return refuse(ctx.req.card, code, stored.error);
  const row = stored.value;
  if (row !== null && (row.card_id !== card || row.base_commit !== base || row.tree_id !== tree))
    return refuse(ctx.req.card, code, "verification result does not match the shipping checkout");
  return ok(row?.passed === true ? row : null);
}

/** Every repo of the card has a PASS static verify; this repo's carry record holds. */
async function staticPassed(ctx: Ctx, key: Key, parts: readonly OwedPart[]): Promise<Step<void>> {
  for (const part of parts) {
    const verify = await passedIn(ctx, part, "static");
    if (!verify.ok) return verify;
    if (verify.value === null) {
      return refuse(
        ctx.req.card,
        "no-verify-pass",
        `no PASS devd verify result for ${whereOf(part)}; run devd verify`,
      );
    }
    // The carry record of another repo is checked by the ship of that repo.
    const guarded = part.own ? await carryGuard(ctx, key, verify.value.result) : ok(undefined);
    if (!guarded.ok) return guarded;
  }
  return ok(undefined);
}

async function gate(ctx: Ctx, key: Key): Promise<Step<void>> {
  const unread = unreadActionable(ctx.deps.store, ctx.req.card);
  if (unread.length > 0) {
    return refuse(
      ctx.req.card,
      "unread-message",
      `unread message ${unread.join(", ")}; run devd inbox`,
    );
  }
  const owed = await owedOf(ctx, key);
  if (!owed.ok) return owed;
  const { review, parts } = owed.value;
  const verified = await staticPassed(ctx, key, parts);
  if (!verified.ok) return verified;
  let passed: boolean;
  try {
    passed = await reviewsOf(ctx).reviewPassed(ctx.req.card, review.base, review.tree);
  } catch (cause) {
    return ledgerRefusal(ctx, cause);
  }
  if (!passed) {
    return refuse(
      ctx.req.card,
      "no-review-pass",
      `no PASS code review for base ${short(review.base)} and tree ${short(review.tree)}; run devd review`,
    );
  }
  for (const part of parts) {
    const verified = await passedIn(ctx, part, "full");
    if (!verified.ok) return verified;
    if (verified.value === null)
      return refuse(
        ctx.req.card,
        "no-full-pass",
        `no PASS devd verify --full result for ${whereOf(part)}; run devd verify --full`,
      );
  }
  return ok(undefined);
}

const PLACEHOLDER_SUBJECT = /^(wip|tmp|temp|fixup|squash|todo|\.+)$/i;

/** A subject line that says what the change is: not empty, not a fixup or a placeholder. */
function realSubject(message: string): boolean {
  const subject = message.split("\n")[0]?.trim() ?? "";
  return (
    subject !== "" && !/^(fixup|squash|amend)!/.test(subject) && !PLACEHOLDER_SUBJECT.test(subject)
  );
}

/**
 * Makes the branch one commit on the base, with the message of its oldest commit that
 * has a real subject line once its attribution lines are dropped (see `stripAttribution`).
 * A branch of one commit is rewritten only when dropping those lines changes its message.
 * The tree and the base stay, so the gate results stay valid. Null when the branch has no
 * commit beyond its base: the caller decides whether that refuses.
 */
async function squash(ctx: Ctx, key: Key): Promise<Step<Key | null>> {
  const commits = fromVcs(ctx.req.card, await ctx.git.commitsSince(key.base, key.head));
  if (!commits.ok) return commits;
  if (commits.value.length === 0) return ok(null);
  const cleaned = commits.value.map((c) => ({ ...c, message: stripAttribution(c.message) }));
  const chosen = cleaned.find((c) => realSubject(c.message));
  if (chosen === undefined) {
    return refuse(ctx.req.card, "no-subject", "no commit on the branch has a real subject line");
  }
  if (commits.value.length === 1 && commits.value[0]?.message.trimEnd() === chosen.message)
    return ok(key);
  const head = fromVcs(
    ctx.req.card,
    await ctx.git.squash(key.tree, key.base, chosen.message, key.head),
  );
  return head.ok ? ok({ ...key, head: head.value }) : head;
}

function splitMessage(message: string): { subject: string; body: string } {
  const [subject = "", ...rest] = message.trim().split("\n");
  return { subject: subject.trim(), body: rest.join("\n").trim() };
}

function scan(ctx: Ctx, message: string, pr: PullRequest | null): Step<void> {
  const sources: ScannedText[] = [
    { name: "commit message", text: message },
    ...(pr === null ? [] : [{ name: "PR body", text: pr.body }]),
  ];
  const hit = findPrivateReference(sources, {
    teams: teamsOf(ctx.deps.tracker.connection),
  });
  if (hit === null) return ok(undefined);
  return refuse(ctx.req.card, "private-reference", `${hit.source} line ${hit.line}: ${hit.text}`);
}

/** What a fetch found: the default branch, and the rebase it needed. */
type Fetched = {
  readonly main: string;
  readonly rebased: boolean;
  /** Set after a rebase: the verified PASS still holds for the rebased head. */
  readonly carried: boolean;
};

/**
 * Fetches, and when the default branch moved, rebases the card onto it. Runs under the
 * repository's lock, one card at a time. Returns the fetched default branch commit, whether
 * the card was rebased, and whether the carried PASS holds after that rebase.
 */
async function fetchAndRebase(ctx: RebaseCtx, key: Key): Promise<Step<Fetched>> {
  return withRepoLock(ctx, async (): Promise<Step<Fetched>> => {
    const fetched = fromVcs(ctx.req.card, await ctx.git.fetch());
    if (!fetched.ok) return fetched;
    const main = fromVcs(ctx.req.card, await ctx.git.resolve(defaultRef(ctx)));
    if (!main.ok) return main;
    if (main.value === null)
      return refuse(
        ctx.req.card,
        "no-default-branch",
        `origin has no ${ctx.config.default_branch}`,
      );
    const current = fromVcs(ctx.req.card, await ctx.git.isAncestor(main.value, key.head));
    if (!current.ok) return current;
    if (current.value) return ok({ main: main.value, rebased: false, carried: false });
    // Only the checkout that owns verification can synchronize and verify the moved base.
    if (ctx.deps.verification !== undefined)
      return ok({ main: main.value, rebased: true, carried: false });
    const moved = await rebaseOnto(ctx, key, main.value);
    return moved.ok ? ok({ main: main.value, rebased: true, carried: moved.value }) : moved;
  });
}

const CONFLICT_FILES_SHOWN = 10;

/** `: conflicts in <f1>, <f2>` with at most 10 files then `and <n> more`; "" for none. */
function conflictList(files: readonly string[]): string {
  if (files.length === 0) return "";
  const shown = files.slice(0, CONFLICT_FILES_SHOWN).join(", ");
  const more = files.length - CONFLICT_FILES_SHOWN;
  return `: conflicts in ${shown}${more > 0 ? `, and ${more} more` : ""}`;
}

/**
 * Rebases the card onto `main`, marks it rebased and carries a PASS review when it can.
 * True when the verified PASS holds for the rebased head: the card's patch is unchanged and
 * master changed none of the card's files.
 */
async function rebaseOnto(ctx: RebaseCtx, key: Key, main: string): Promise<Step<boolean>> {
  const before = fromVcs(ctx.req.card, await ctx.git.patchId(key.base, key.head));
  if (!before.ok) return before;
  const reviewed = await reviewKeyNow(ctx, key);
  if (!reviewed.ok) return reviewed;
  const rebased = fromVcs(ctx.req.card, await ctx.git.rebase(main, key.base));
  if (!rebased.ok) return rebased;
  if (!rebased.value.clean) {
    return refuse(
      ctx.req.card,
      "rebase-conflict",
      `the card does not rebase cleanly onto ${short(main)}${conflictList(rebased.value.files)}`,
    );
  }
  try {
    await reviewsOf(ctx).markRebased(ctx.req.card);
  } catch (cause) {
    return ledgerRefusal(ctx, cause);
  }
  const marked = await markCleanRebase(ctx, key.tree);
  if (!marked.ok) return marked;
  const carried = await carryOverRebase(ctx, key, main, before.value, reviewed.value);
  if (!carried.ok) return carried;
  return ok(carried.value && (await disjointFromMaster(ctx, key, main)));
}

/** True when master changed none of the files the card changed since the card's base. */
async function disjointFromMaster(ctx: RebaseCtx, old: Key, main: string): Promise<boolean> {
  const delta = await ctx.git.changedPaths(old.base, main);
  const mine = await ctx.git.changedPaths(old.base, old.head);
  if (!delta.ok || !mine.ok) return false;
  const touched = new Set(mine.value);
  return !delta.value.some((p) => touched.has(p));
}

type ReviewedAt = { readonly base: string; readonly tree: string };

/**
 * The key of the card's review now: of a card of several repositories, the key of all its
 * worktrees together; else `own`, the key of this worktree.
 */
async function reviewKeyNow(ctx: RebaseCtx, own: ReviewedAt): Promise<Step<ReviewedAt>> {
  const { store, clock, logger } = ctx.deps;
  // Only the two ids: the caller may pass a wider key, and HQ refuses an unknown field.
  const one = { base: own.base, tree: own.tree };
  if (clock === undefined || logger === undefined) return ok(one);
  const all = await cardKeyOf(store, ctx.req.card, { clock, logger });
  if (!all.ok) return refuse(ctx.req.card, "git-failed", all.error);
  if (all.value === null) return ok(one);
  return ok({ base: all.value.baseCommit, tree: all.value.headTree });
}

/** Tells a later `devd verify` that this rebase had no conflict. */
export async function markCleanRebase(
  ctx: {
    readonly req: { readonly card: string };
    readonly git: Pick<ShipGit, "root" | "revParse">;
  },
  fromTree: string,
): Promise<Step<void>> {
  const to = fromVcs(ctx.req.card, await ctx.git.revParse("HEAD^{commit}"));
  if (!to.ok) return to;
  try {
    const file = join(ctx.git.root, CLEAN_REBASE_FILE);
    mkdirSync(dirname(file), { recursive: true });
    const record = { from_tree: fromTree, to_head: to.value };
    writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    return refuse(ctx.req.card, "git-failed", `could not record the clean rebase: ${detail}`);
  }
  return ok(undefined);
}

/**
 * True when the repo skips the repeat review only for a base delta that misses the branch's
 * files, and the delta from `oldBase` to `main` touches one of them. Without that setting
 * a PASS review carries over a clean rebase with an unchanged patch id, as it always did.
 */
async function reviewMustRepeat(
  ctx: RebaseCtx,
  oldBase: string,
  main: string,
  head: string,
): Promise<Step<boolean>> {
  if (ctx.config.verify?.after_clean_rebase.review !== "skip-if-same-patch") return ok(false);
  const delta = fromVcs(ctx.req.card, await ctx.git.changedPaths(oldBase, main));
  if (!delta.ok) return delta;
  const mine = fromVcs(ctx.req.card, await ctx.git.changedPaths(main, head));
  if (!mine.ok) return mine;
  const touched = new Set(mine.value);
  return ok(delta.value.some((p) => touched.has(p)));
}

/**
 * After a clean rebase, carries the PASS review to the new key when the card's patch
 * did not change. True when the patch did not change. Any error leaves nothing carried.
 */
async function carryOverRebase(
  ctx: RebaseCtx,
  old: Key,
  main: string,
  patchBefore: string | null,
  reviewed: ReviewedAt,
): Promise<Step<boolean>> {
  const head = fromVcs(ctx.req.card, await ctx.git.revParse("HEAD^{commit}"));
  if (!head.ok) return head;
  const tree = fromVcs(ctx.req.card, await ctx.git.revParse(`${head.value}^{tree}`));
  if (!tree.ok) return tree;
  const patchAfter = fromVcs(ctx.req.card, await ctx.git.patchId(main, head.value));
  if (!patchAfter.ok) return patchAfter;
  if (patchBefore === null || patchBefore !== patchAfter.value) return ok(false);
  const overlap = await reviewMustRepeat(ctx, old.base, main, head.value);
  if (!overlap.ok) return overlap;
  if (overlap.value) return ok(true);
  const now = await reviewKeyNow(ctx, { base: main, tree: tree.value });
  if (!now.ok) return now;
  try {
    await reviewsOf(ctx).carryReview(ctx.req.card, reviewed, now.value);
  } catch (cause) {
    if (cause instanceof HqLedgerError) return ledgerRefusal(ctx, cause);
    const detail = cause instanceof Error ? cause.message : String(cause);
    return refuse(
      ctx.req.card,
      "git-failed",
      `could not carry the review over the rebase: ${detail}`,
    );
  }
  return ok(true);
}

/** What a push needs: the key to land and the default branch commit the push expects. */
type Pushable = { readonly kind: "push"; readonly key: Key; readonly main: string };

/** The key of the rebased head now checked out, on top of `main`. */
async function rebasedKey(ctx: Ctx, main: string): Promise<Step<Key>> {
  const head = fromVcs(ctx.req.card, await ctx.git.revParse("HEAD^{commit}"));
  if (!head.ok) return head;
  const tree = fromVcs(ctx.req.card, await ctx.git.revParse(`${head.value}^{tree}`));
  return tree.ok ? ok({ base: main, head: head.value, tree: tree.value }) : tree;
}

/** The call's answer after a rebase: the card is In Progress, to be verified again. */
async function rebasedOutcome(ctx: Ctx): Promise<Step<{ kind: "rebased" }>> {
  const moved = await moveTo(ctx, "in_progress");
  return moved.ok ? ok({ kind: "rebased" }) : moved;
}

/**
 * Fetches and, after a rejected push, rebases. When master changed none of the card's
 * files the carried PASS holds: the rebased head is to be pushed with no new gate. Otherwise
 * the call answers `rebased` and the Engineer verifies again.
 */
async function fetchForPush(ctx: Ctx, key: Key): Promise<Step<Pushable | { kind: "rebased" }>> {
  const step = await fetchAndRebase(ctx, key);
  if (!step.ok) return step;
  const { main, rebased, carried } = step.value;
  if (!rebased) return ok({ kind: "push", key, main });
  if (!carried) return rebasedOutcome(ctx);
  const next = await rebasedKey(ctx, main);
  return next.ok ? ok({ kind: "push", key: next.value, main }) : next;
}

/** Names the pushed commit, so a failed CI run on it reaches the Engineer who pushed it. */
export async function announcePush(
  ctx: { readonly req: ShipRequest; readonly deps: Pick<ShipDeps, "store" | "events"> },
  commit: string,
  branch: string,
): Promise<void> {
  await eventsOf(ctx.deps).append("ship.pushed", {
    card: ctx.req.card,
    commit,
    branch,
    repo: ctx.req.repo,
    ...(ctx.req.repoKey === undefined ? {} : { repo_key: ctx.req.repoKey }),
  });
}

/**
 * After a rejected push: the push to try next, or the outcome that ends the call. The push is
 * tried again once, after the rebase, when master moved and the carried PASS holds; a push
 * that failed with master unmoved, or a second rejection, refuses.
 */
async function afterRejectedPush(
  ctx: Ctx,
  at: Pushable,
  failure: VcsError,
  retried: boolean,
): Promise<Step<Pushable | { kind: "rebased" }>> {
  const code = failure.kind === "failed" ? "push-rejected" : failure.kind;
  if (code !== "push-rejected" || retried) return refuse(ctx.req.card, code, failure.detail);
  const next = await fetchForPush(ctx, at.key);
  if (!next.ok || next.value.kind === "rebased") return next;
  // No rebase: master did not move past the card, so the push failed for another cause.
  if (next.value.key.head === at.key.head) return refuse(ctx.req.card, code, failure.detail);
  return next;
}

/** Direct: pushes the squashed commit to the default branch, only while the remote is still at the fetched commit. */
async function landDirect(ctx: Ctx, key: Key, main: string): Promise<Step<ShipOutcome>> {
  let at: Pushable = { kind: "push", key, main };
  for (let retried = false; ; retried = true) {
    // Written before the push: a landing that HQ does not hold must never be on the remote.
    const recorded = fromLedger(
      ctx.req.card,
      await ctx.ledger.recordLanding(ctx.cardId, at.key.head),
    );
    if (!recorded.ok) return recorded;
    const pushed = await ctx.git.pushWithLease(ctx.config.default_branch, at.main, at.key.head);
    if (pushed.ok) break;
    const next = await afterRejectedPush(ctx, at, pushed.error, retried);
    if (!next.ok) return next;
    if (next.value.kind === "rebased") return ok(next.value);
    at = next.value;
  }
  await announcePush(ctx, at.key.head, ctx.config.default_branch);
  const files = fromVcs(ctx.req.card, await ctx.git.changedFiles(`${at.key.head}^`, at.key.head));
  if (!files.ok) return files;
  return landed(ctx, ctx.deps.clock.now(), files.value, at.key.head);
}

type CiState =
  | { readonly kind: "success" }
  | { readonly kind: "waiting"; readonly names: readonly string[] }
  | { readonly kind: "failed"; readonly name: string };

/**
 * Every named check must have succeeded. The latest result of a name in one source is the
 * one with the greatest id; a name in both sources counts only when each latest succeeded.
 */
function ciState(names: readonly string[], results: readonly CheckResult[]): CiState {
  const waiting: string[] = [];
  for (const name of names) {
    const latest = new Map<CheckResult["source"], CheckResult>();
    for (const r of results) {
      const best = latest.get(r.source);
      if (r.name === name && (best === undefined || r.id > best.id)) latest.set(r.source, r);
    }
    const states = [...latest.values()].map((r) => r.state);
    if (states.includes("failure")) return { kind: "failed", name };
    if (states.length === 0 || states.includes("pending")) waiting.push(name);
  }
  return waiting.length === 0 ? { kind: "success" } : { kind: "waiting", names: waiting };
}

/** PR: pushes the branch, opens the PR once, waits for the named checks, then merges. */
export async function landPr(
  ctx: Ctx,
  key: Key,
  message: string,
  found: PullRequest | null,
  /** What a wait and a merge do to the card; unset, the steps of a card of one repo. */
  end: {
    readonly waiting: () => Promise<Step<void>>;
    readonly merged: (pr: PullRequest) => Promise<Step<ShipOutcome>>;
  } = { waiting: () => moveTo(ctx, "in_review"), merged: (pr) => landedPr(ctx, pr) },
): Promise<Step<ShipOutcome>> {
  const remote = fromVcs(ctx.req.card, await ctx.git.resolve(`refs/remotes/origin/${ctx.branch}`));
  if (!remote.ok) return remote;
  if (remote.value !== key.head) {
    const pushed = fromVcs(
      ctx.req.card,
      await ctx.git.pushWithLease(ctx.branch, remote.value, key.head),
    );
    if (!pushed.ok) return pushed;
    await announcePush(ctx, key.head, ctx.branch);
  }
  const { subject, body } = splitMessage(message);
  let pr = found;
  if (pr === null) {
    const base = ctx.config.default_branch;
    const opened = await hostCall(ctx, "openPr", () =>
      ctx.host.openPr({ branch: ctx.branch, base, title: subject, body }),
    );
    if (!opened.ok) return opened;
    pr = opened.value;
  }
  const checks = await checksFor(ctx, pr, key.head);
  if (!checks.ok) return checks;
  if (checks.value.kind === "waiting") {
    const moved = await end.waiting();
    if (!moved.ok) return moved;
    return ok(
      found === null
        ? { kind: "pr-open", url: pr.url }
        : { kind: "ci-pending", waiting: checks.value.names },
    );
  }
  // Stored before the merge: a merge that HQ holds no read of is never asked for.
  const stored = await storeChecksRead(ctx, key.head, checks.value.read, "merge");
  if (!stored.ok) return stored;
  const merged = await hostCall(ctx, "merge", () =>
    ctx.host.merge(pr.number, key.head, { subject, body }),
  );
  if (!merged.ok) return merged;
  return end.merged(merged.value);
}

/** A full git object id: 40 hex digits (SHA-1) or 64 (SHA-256), lower case. */
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * A PR counts as landed only when the host shows it merged, with its merge time. A
 * merge that is queued, or merged without a reported time or merge commit, waits in review.
 */
async function waitForMerge(ctx: Ctx, what: string): Promise<Step<ShipOutcome>> {
  const moved = await moveTo(ctx, "in_review");
  if (!moved.ok) return moved;
  return ok({ kind: "ci-pending", waiting: [what] });
}

export async function landedPr(ctx: Ctx, pr: PullRequest): Promise<Step<ShipOutcome>> {
  const waitFor = (what: string) => waitForMerge(ctx, what);
  if (pr.state === "merged" && pr.mergedAt !== null) {
    if (pr.mergeCommit === null || !COMMIT_ID.test(pr.mergeCommit)) {
      return waitFor("the host to report the merge commit");
    }
    const recorded = await storeMerged(ctx, pr.headSha, pr.mergeCommit, pr.number);
    if (!recorded.ok) return recorded;
    const outcome = await landed(ctx, pr.mergedAt, pr.changedFiles, pr.mergeCommit);
    if (outcome.ok && outcome.value.kind === "merged")
      await verifyUntestedMain(ctx, pr.mergeCommit);
    return outcome;
  }
  return waitFor("the host to finish the merge");
}

/** One shell word: single-quoted, so a test command with spaces or symbols runs as written. */
const shellWord = (w: string) => `'${w.replaceAll("'", "'\\''")}'`;

/**
 * After a merge: main may hold a tree that no full verification has tested, because the merge
 * joined changes that each passed on an older main. Tests that main at once, so the deploy and
 * the live checks do not wait for the next landing. The commit is the merge commit, or the
 * newest main when it moved on from the merge. A pass is stored on HQ for its tree; a failure
 * is recorded as a red main by the step of `devd verify`. The card stays landed in every case:
 * a lost, failed or unreadable verification only prints a line.
 */
async function verifyUntestedMain(ctx: Ctx, mergeCommit: string): Promise<void> {
  const seams = ctx.deps.baseRed;
  const test = ctx.config.test;
  if (seams === undefined || test === undefined) return;
  const say = (line: string) => ctx.deps.notice?.(`devd ship: ${line}\n`);
  try {
    const target = await untestedMain(ctx, mergeCommit);
    if (!target.ok) return say(`main is not verified: ${target.error}`);
    if (target.value === null) return;
    const { commit, tree } = target.value;
    say(`no full pass holds the tree of ${short(commit)}; running the full verification on it`);
    const exec = seams.exec ?? execOf(seams.env, ctx.deps.clock, ctx.deps.logger);
    const started = ctx.deps.clock.now();
    const ran = await runOnBase(
      { root: ctx.git.root, exec, scratchEnv: seams.env, timeoutMs: seams.timeoutMs },
      commit,
      test.map(shellWord).join(" "),
    );
    const what = `the full verification of ${short(commit)}`;
    if (ran === null || ran.timedOut || ran.exitCode === null)
      return say(`${what} ended without a result`);
    if (ran.exitCode === 0) return say(await storeMainPass(ctx, commit, tree, started, what));
    const failing = failingIds(ran.output, "");
    if (failing.length === 0) return say(await recordWholeSuiteRed(ctx, commit, what, ran.output));
    const answer = await verifyBaseRed({
      store: ctx.deps.store,
      env: seams.env,
      clock: ctx.deps.clock,
      logger: ctx.deps.logger,
      timeoutMs: seams.timeoutMs,
      exec,
      ...(ctx.deps.incidents === undefined ? {} : { incidents: ctx.deps.incidents }),
      warn: say,
    })({
      base: commit,
      failing,
      evidence: ran.output.slice(-2000),
      root: ctx.git.root,
      config: { test },
    });
    say(`${what} failed${answer === null || answer.text === "" ? "" : `: ${answer.text}`}`);
  } catch (e) {
    say(`main is not verified: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** A failure that names no test file: nothing can be re-run by name, so the incident is the whole suite. */
async function recordWholeSuiteRed(
  ctx: Ctx,
  commit: string,
  what: string,
  output: string,
): Promise<string> {
  const origin = await ctx.git.originUrl();
  if (!origin.ok || origin.value === null) return `${what} failed; no origin names the repo`;
  const rows = ctx.deps.incidents ?? localIncidents(ctx.deps.store);
  await rows.open(origin.value, commit, WHOLE_SUITE_CHECK, `${what} failed`, output.slice(-2000));
  return `${what} failed; the full suite is recorded as a red main`;
}

/**
 * The commit and tree to verify after a merge: the newest main when it came after the merge,
 * else the merge commit. Null when a full pass already holds that tree.
 */
async function untestedMain(
  ctx: Ctx,
  mergeCommit: string,
): Promise<Result<{ commit: string; tree: string } | null, string>> {
  const { git, ledger } = ctx;
  const fetched = await git.fetch();
  if (!fetched.ok) return err(fetched.error.detail);
  const newest = await git.resolve(defaultRef(ctx));
  const later = newest.ok && newest.value !== null && newest.value !== mergeCommit;
  const after = later ? await git.isAncestor(mergeCommit, newest.value) : null;
  const commit = later && after?.ok === true && after.value ? newest.value : mergeCommit;
  const tree = await git.revParse(`${commit}^{tree}`);
  if (!tree.ok) return err(tree.error.detail);
  const known = await ledger.hasFullPass(tree.value);
  if (!known.ok) return known;
  return ok(known.value ? null : { commit, tree: tree.value });
}

/** Stores the full pass of main for its tree on HQ; the line that says what happened. */
async function storeMainPass(
  ctx: Ctx,
  commit: string,
  tree: string,
  started: number,
  what: string,
): Promise<string> {
  const now = ctx.deps.clock.now();
  const result = VerifyResult.parse({
    card_id: ctx.req.card,
    base_commit: commit,
    head_commit: commit,
    tree_id: tree,
    passed: true,
    error_code: null,
    detail: "the full test command passed on main after a merge",
    class: "no_behaviour",
    reason: "full verification of main after a merge",
    fix_check: null,
    base_outcomes: null,
    head_outcomes: null,
    attempt: 1,
    duration_ms: Math.max(0, now - started),
    verified_at: now,
  });
  const stored = await ctx.ledger.recordFullPass({
    card_id: ctx.cardId,
    base_commit: commit,
    tree_id: tree,
    passed: true,
    verified_at: now,
    result,
  });
  return stored.ok
    ? `${what} passed and is stored`
    : `${what} passed; storing it failed: ${stored.error}`;
}

/** What `devd ship` read of the checks of a commit, as the `ship.checks-read` event holds it. */
type ChecksRead = Pick<ChecksReadInput, "rule" | "results">;

/** The checks of the pushed commit: still to wait for, or read and fit to merge on. */
type ChecksVerdict =
  | { readonly kind: "waiting"; readonly names: readonly string[] }
  | { readonly kind: "passed"; readonly read: ChecksRead };

const waitingFor = (names: readonly string[]): Step<ChecksVerdict> =>
  ok({ kind: "waiting", names });

/** Appends the `ship.checks-read` event on HQ's store; a failed write refuses. */
async function storeChecksRead(
  ctx: Ctx,
  head: string,
  read: ChecksRead,
  outcome: ChecksReadInput["outcome"],
): Promise<Step<void>> {
  const res = await ctx.ledger.recordChecksRead({ card: ctx.req.card, head, outcome, ...read });
  return res.ok ? res : refuse(ctx.req.card, "checks-failed", res.error);
}

/** Appends the `ship.merged` event before the landing is finished; a failed write refuses. */
async function storeMerged(
  ctx: Ctx,
  head: string,
  mergeCommit: string,
  pr?: number,
): Promise<Step<void>> {
  const res = await ctx.ledger.recordMerged({
    card: ctx.req.card,
    head,
    merge_commit: mergeCommit,
    ...(pr === undefined ? {} : { pr }),
    no_environment: ctx.config.pmv_environment === undefined,
  });
  return res.ok ? res : refuse(ctx.req.card, "checks-failed", res.error);
}

const toRecord = (r: CheckResult) => ({ name: r.name, source: r.source, id: r.id, state: r.state });

/**
 * The checks to wait for on `head`, or the read to merge on. With `ship_checks` the named
 * checks count; without, every check run and status of the commit counts. A failed check
 * refuses. A read of nothing waits until the window after the push has passed, then merges.
 */
async function checksFor(ctx: Ctx, pr: PullRequest, head: string): Promise<Step<ChecksVerdict>> {
  if (pr.headSha !== head) return waitingFor(["the PR head to reach the pushed commit"]);
  const runs = await within(
    ctx.req.card,
    ctx.deadline,
    "the code host's checksAt",
    async () => ok(await ctx.host.checksAt(head)),
    (e: CodeHostError) => e.detail,
    "checks-failed",
  );
  if (!runs.ok) return runs;
  if (runs.value.kind === "unreadable") return waitingFor(["checks-unreadable"]);
  const results = runs.value.value;
  const named = ctx.config.ship_checks;
  const rule = named.length > 0 ? "named" : "all-runs";
  const names = named.length > 0 ? named : [...new Set(results.map((r) => r.name))];
  let read: ChecksRead = {
    rule,
    results: results.filter((r) => names.includes(r.name)).map(toRecord),
  };
  if (rule === "all-runs" && results.length === 0) {
    const window = await ctx.ledger.recordChecksWindow({
      card: ctx.req.card,
      head,
      created_at: pr.createdAt,
    });
    if (!window.ok) return refuse(ctx.req.card, "checks-failed", window.error);
    // The store that holds the window judges its end, so a skewed worker clock cannot cut it short.
    if (window.value.now < window.value.until) return waitingFor(["checks to register"]);
    read = { rule: "none", results: [] };
  }
  const state = ciState(names, results);
  if (state.kind === "failed") {
    const stored = await storeChecksRead(ctx, head, read, "refused");
    if (!stored.ok) return stored;
    return refuse(ctx.req.card, "check-failed", `${state.name} failed on ${short(head)}`);
  }
  return state.kind === "waiting" ? waitingFor(state.names) : ok({ kind: "passed", read });
}

/** An address as shown in a refusal: no user name or password. */
function shown(url: string | null): string {
  return url === null ? "no origin" : url.replace(/^([a-z][a-z0-9+.-]*:\/\/)?[^/@]*@/i, "$1");
}

/** Whether the selected clone owns the worktree: same common dir, or same origin URL. */
async function ownsWorktree(
  req: ShipRequest,
  selected: ShipGit,
  worktree: ShipGit,
): Promise<Step<{ owned: boolean; want: string | null; have: string | null }>> {
  if (realpathSync(selected.commonDir) === realpathSync(worktree.commonDir)) {
    return ok({ owned: true, want: null, have: null });
  }
  const want = fromVcs(req.card, await selected.originUrl());
  if (!want.ok) return want;
  const have = fromVcs(req.card, await worktree.originUrl());
  if (!have.ok) return have;
  const owned = want.value !== null && want.value === have.value;
  return ok({ owned, want: want.value, have: have.value });
}

/** Refuses a worktree that is not a checkout of the configured repository at `path`. */
async function ownedBy(
  req: ShipRequest,
  deps: ShipDeps,
  deadline: Deadline,
  worktree: ShipGit,
  path: string,
): Promise<Step<void>> {
  const selected = fromVcs(req.card, await ShipGit.open(path, deps.git, deadline, req.card));
  if (!selected.ok) return selected;
  const owned = await ownsWorktree(req, selected.value, worktree);
  if (!owned.ok) return owned;
  if (owned.value.owned) return ok(undefined);
  return refuse(
    req.card,
    "repo-config",
    `the worktree ${worktree.root} does not belong to the task's selected repository ${path}; the selected clone's origin is ${shown(owned.value.want)} and the worktree's origin is ${shown(owned.value.have)}; run devd ship from that repository's task worktree`,
  );
}

/** Opens the worktree, its config and the card. */
/** The card's text, read within the deadline. */
function cardText(
  req: ShipRequest,
  deps: ShipDeps,
  deadline: Deadline,
): Promise<Step<Ctx["card"]>> {
  return within(
    req.card,
    deadline,
    "the tracker",
    () => readCardText(deps.store, deps.tracker, req.card),
    (e: CardError) => describeCardError(e),
    // Without a key the only failure is a missing saved text.
    "tracker" in deps.tracker ? "tracker-failed" : "no-card-text",
  );
}

/** Exported for the tests of the check gate. */
export async function openCtx(
  req: ShipRequest,
  deps: ShipDeps,
  deadline: Deadline,
  /** The card text another repo of the same call already read. */
  read?: Ctx["card"],
): Promise<Step<Ctx>> {
  const git = fromVcs(
    req.card,
    await ShipGit.open(req.cwd, deps.git, deadline, req.card, {
      lockDir: deps.lockDir,
      clock: deps.clock,
      label: `push ${req.card}`,
      ...(deps.notice === undefined ? {} : { notice: deps.notice }),
    }),
  );
  if (!git.ok) return git;
  if (req.repositoryPath !== undefined) {
    const owned = await ownedBy(req, deps, deadline, git.value, req.repositoryPath);
    if (!owned.ok) return owned;
  }
  const config = loadRepoConfig(repoConfigPath(git.value.root, git.value.commonDir));
  if (!config.ok) return refuse(req.card, "repo-config", describeConfigError(config.error));
  const branch = fromVcs(req.card, await git.value.branch());
  if (!branch.ok) return branch;
  if (branch.value === null)
    return refuse(req.card, "detached-head", "check out the card's branch");
  if (branch.value === config.value.default_branch) {
    return refuse(req.card, "default-branch", `ship from the card's branch, not ${branch.value}`);
  }
  const card = read !== undefined ? ok(read) : await cardText(req, deps, deadline);
  if (!card.ok) return card;
  const host = deps.host({ cwd: git.value.root, timeoutMs: () => deadline.remainingMs() });
  return ok({
    req,
    deps,
    ledger: deps.ledger ?? localLedger(deps.store),
    cardId: CardId.parse(req.card),
    deadline,
    git: git.value,
    host,
    config: config.value,
    branch: branch.value,
    card: card.value,
  });
}

/**
 * Refuses when the card text changed since the Engineer last read it, or a parent message
 * (tl or em) is not yet acknowledged with `devd ack`. A read clears the refusal.
 */
export function staleRead(
  store: Store,
  card: string,
  text: { readonly title: string; readonly description: string },
  /** On a worker, whether HQ holds an unacknowledged parent message; unset, the local store. */
  remoteUnacked?: boolean,
): Step<undefined> {
  const read = engineerReadHash(store, card);
  const active = store
    .listSessions()
    .some((r) => r.name === engineerName(storedKey(card)) && r.status !== "gone");
  // A live Engineer with no kept read (briefed before the hash) must read the card once.
  if (
    (read === null && active) ||
    (read !== null && read !== hashOf(text.title, text.description))
  ) {
    return refuse(
      card,
      "no-card-text",
      `the card text changed since you read it, or you have not read it yet; run devd card show ${card} --body, then ${again({ card })}`,
    );
  }
  const unread = remoteUnacked ?? parentMessageUnacked(store, card);
  if (unread) {
    return refuse(
      card,
      "no-card-text",
      `a message from your parent is unacknowledged; run devd inbox, read it, run devd ack <id>, then ${again({ card })}`,
    );
  }
  return ok(undefined);
}

/**
 * The checks before anything leaves the machine: a clean worktree, the gate, the squash.
 * The message is null when the branch has no commit beyond its base.
 */
async function prepare(ctx: Ctx): Promise<Step<{ key: Key; message: string | null }>> {
  let remote: boolean | undefined;
  if (ctx.deps.parentUnacked !== undefined) {
    if (ctx.deadline.expired()) {
      return refuse(ctx.req.card, "timed-out", "no time left to ask HQ for your messages");
    }
    // The question to HQ ends with the call's own deadline.
    const asked = await ctx.deps.parentUnacked(ctx.deadline.remainingMs());
    if (!asked.ok) {
      return refuse(
        ctx.req.card,
        "hq-failed",
        `HQ cannot be reached for your messages: ${asked.error}`,
      );
    }
    remote = asked.value;
  }
  const stale = staleRead(ctx.deps.store, ctx.req.card, ctx.card, remote);
  if (!stale.ok) return stale;
  const changes = fromVcs(ctx.req.card, await ctx.git.changes());
  if (!changes.ok) return changes;
  if (changes.value.length > 0) {
    return refuse(
      ctx.req.card,
      "dirty-worktree",
      `commit or drop these changes first: ${changes.value.join(", ")}`,
    );
  }
  const key = await currentKey(ctx);
  if (!key.ok) return key;
  const gated = await gate(ctx, key.value);
  if (!gated.ok) return gated;
  const squashed = await squash(ctx, key.value);
  if (!squashed.ok) return squashed;
  if (squashed.value === null) return ok({ key: key.value, message: null });
  const message = fromVcs(ctx.req.card, await ctx.git.message(squashed.value.head));
  if (!message.ok) return message;
  return ok({ key: squashed.value, message: message.value });
}

async function alreadyLanded(ctx: Ctx): Promise<Step<ShipOutcome>> {
  if (ctx.card.state === null || ctx.card.state === ctx.deps.tracker.connection.states.done)
    return ok({ kind: "merged" });
  const moved = await moveTo(ctx, "in_review");
  return moved.ok ? ok({ kind: "merged" }) : moved;
}

/** The recorded merge as the outcome when it covers the branch head; else null. */
export async function reuseMerged(ctx: Ctx, row: CardRow): Promise<Step<ShipOutcome> | null> {
  const covers = await landingCoversHead(ctx);
  if (!covers.ok) return covers;
  if (covers.value === null) return null;
  const { commit, head, pr } = covers.value;
  if (commit === null) return waitForMerge(ctx, "the host to report the merge commit");
  if (head !== null) {
    const recorded = await storeMerged(ctx, head, commit, pr);
    if (!recorded.ok) return recorded;
  }
  // A push or a merge that succeeded before a crash is recorded here, once.
  const finished = fromLedger(
    ctx.req.card,
    await ctx.ledger.finishLanding({
      card_id: ctx.cardId,
      commit,
      repo: ctx.req.repo,
      merge_time: row.merge_time ?? ctx.deps.clock.now(),
      card_class: row.card_class ?? "1-3",
      connection: ctx.deps.tracker.name,
    }),
  );
  return finished.ok ? alreadyLanded(ctx) : finished;
}

/** One repo of a card of several repositories, in one call. */
type Part = {
  readonly key: string;
  readonly ctx: Ctx;
  /** The stored landing of this repo, or null. */
  landing: RepoLandingRow | null;
};

/** A stored landing as its writer gives it. */
function inputOf(row: RepoLandingRow): RepoLandingInput {
  const { at: _at, ...input } = row;
  return input;
}

/** Writes the landing of one repo, on the ledger and for the key readers of this machine. */
async function saveLanding(part: Part, row: RepoLandingInput): Promise<Step<void>> {
  const { ctx } = part;
  const saved = fromLedger(ctx.req.card, await ctx.ledger.recordRepoLanding(row));
  if (!saved.ok) return saved;
  // On a worker the ledger is HQ's store; `cardKeyOf` reads the local one.
  if (ctx.deps.ledger !== undefined) ctx.deps.store.recordRepoLanding(row);
  part.landing = { ...row, at: ctx.deps.clock.now() };
  return ok(undefined);
}

/**
 * Whether this repo of the card has landed and its worktree still holds the landed tree. A
 * landing written before a push or a merge whose result was never stored is settled from
 * the remote: the default branch, or the merged PR.
 */
async function partLanded(part: Part): Promise<Step<boolean | ShipOutcome>> {
  const { ctx, landing } = part;
  if (landing === null) return ok(false);
  const head = fromVcs(ctx.req.card, await ctx.git.revParse("HEAD^{commit}"));
  if (!head.ok) return head;
  const tree = fromVcs(ctx.req.card, await ctx.git.revParse(`${head.value}^{tree}`));
  if (!tree.ok) return tree;
  if (landing.head_tree !== tree.value) return ok(false);
  if (landing.merged_at !== null) return ok(true);
  return ctx.config.ship_mode === "pr"
    ? settlePr(part, head.value)
    : settleDirect(part, landing, head.value);
}

/** PR mode: a merged PR of `head` whose merge was never stored is stored now. */
async function settlePr(part: Part, head: string): Promise<Step<boolean | ShipOutcome>> {
  const { ctx } = part;
  const pr = await hostCall(ctx, "findPr", () => ctx.host.findPr(ctx.branch));
  if (!pr.ok) return pr;
  const found = pr.value;
  if (found?.state !== "merged" || found.headSha !== head) return ok(false);
  // A merge the host has not finished reporting waits: nothing is prepared or pushed again.
  return mergedPart(part, found);
}

/** Direct mode: a landing written before a push that reached the default branch is merged. */
async function settleDirect(
  part: Part,
  landing: RepoLandingRow,
  head: string,
): Promise<Step<boolean>> {
  const { ctx } = part;
  if (landing.commit_sha !== head) return ok(false);
  const inDefault = await withRepoLock(ctx, async () => {
    const fetched = fromVcs(ctx.req.card, await ctx.git.fetch());
    return fetched.ok ? headInDefault(ctx) : fetched;
  });
  if (!inDefault.ok || !inDefault.value) return inDefault;
  const saved = await saveLanding(part, { ...inputOf(landing), merged_at: ctx.deps.clock.now() });
  return saved.ok ? ok(true) : saved;
}

/** Stores the merge of this repo's PR; a merge the host has not finished waits. */
async function mergedPart(part: Part, pr: PullRequest): Promise<Step<ShipOutcome>> {
  const { landing } = part;
  if (landing === null || pr.state !== "merged" || pr.mergedAt === null) {
    return ok({ kind: "ci-pending", waiting: ["the host to finish the merge"] });
  }
  if (pr.mergeCommit === null || !COMMIT_ID.test(pr.mergeCommit)) {
    return ok({ kind: "ci-pending", waiting: ["the host to report the merge commit"] });
  }
  const saved = await saveLanding(part, {
    ...inputOf(landing),
    commit_sha: pr.mergeCommit,
    changed_files: pr.changedFiles,
    merged_at: pr.mergedAt,
  });
  return saved.ok ? ok({ kind: "merged" }) : saved;
}

/**
 * Lands one repo of the card: `merged` when its default branch holds the change. The
 * landing is written before anything leaves the machine. Nothing of the card itself is
 * written or moved here.
 */
async function landPart(
  part: Part,
  ready: Ready,
  message: string,
  main: string,
): Promise<Step<ShipOutcome>> {
  const { ctx } = part;
  const { key } = ready;
  // Counted before the push: a push whose result is never stored keeps its count.
  const files = fromVcs(ctx.req.card, await ctx.git.changedFiles(`${key.head}^`, key.head));
  if (!files.ok) return files;
  const written = await saveLanding(part, {
    card_id: ctx.req.card,
    repo_key: part.key,
    repo: ctx.req.repos?.[part.key] ?? part.key,
    commit_sha: key.head,
    base_commit: key.base,
    head_tree: key.tree,
    changed_files: files.value,
    merged_at: null,
  });
  if (!written.ok) return written;
  if (ctx.config.ship_mode !== "direct") {
    return landPr(ctx, key, message, ready.pr, {
      waiting: async () => ok(undefined),
      merged: (pr) => mergedPart(part, pr),
    });
  }
  const pushed = await ctx.git.pushWithLease(ctx.config.default_branch, main, key.head);
  if (!pushed.ok) {
    const code = pushed.error.kind === "failed" ? "push-rejected" : pushed.error.kind;
    return refuse(ctx.req.card, code, `repo ${part.key}: ${pushed.error.detail}`);
  }
  await announcePush(ctx, key.head, ctx.config.default_branch);
  const saved = await saveLanding(part, {
    ...inputOf(part.landing ?? unreachable()),
    merged_at: ctx.deps.clock.now(),
  });
  return saved.ok ? ok({ kind: "merged" }) : saved;
}

function unreachable(): never {
  throw new Error("the landing of the repo was written before its push");
}

/** True for the landing row of a repo that shipped nothing: its commit is its own base. */
const shippedNothing = (row: Pick<RepoLandingRow, "commit_sha" | "base_commit">): boolean =>
  row.commit_sha === row.base_commit;

/**
 * A repo of the card with no commit beyond its base: nothing is pushed. Its row names its
 * head, which is its base, so every repo of the card has a row that holds its branch.
 */
async function noChangePart(part: Part, key: Key): Promise<Step<void>> {
  const { ctx } = part;
  return saveLanding(part, {
    card_id: ctx.req.card,
    repo_key: part.key,
    repo: ctx.req.repos?.[part.key] ?? part.key,
    // With no commit beyond the base, the head is the base.
    commit_sha: key.head,
    base_commit: key.head,
    head_tree: key.tree,
    changed_files: 0,
    merged_at: ctx.deps.clock.now(),
  });
}

/**
 * Every repo of the card has merged: writes the card's landing once, moves the card and
 * scores the landed diffs of the repos that changed together. A repeat only moves the card.
 * A new change of the first repo after the card landed is a new landing: `finishLanding`
 * names its commit and appends `card.landed` in one step, as for a card of one repo.
 */
async function finishSeveral(ctx: Ctx, parts: readonly Part[]): Promise<Step<ShipOutcome>> {
  const card = fromLedger(ctx.req.card, await ctx.ledger.getCard(ctx.cardId));
  if (!card.ok) return card;
  const rows = parts.map((part) => part.landing ?? unreachable());
  const first = rows[0] ?? unreachable();
  const again = card.value !== null && card.value.merge_time !== null;
  const finished = fromLedger(
    ctx.req.card,
    await ctx.ledger.finishLanding({
      card_id: ctx.cardId,
      // The commit of the first repo: the one Git reads of the card's landing use.
      commit: first.commit_sha,
      repo: ctx.req.repo,
      merge_time: Math.max(...rows.map((r) => r.merged_at ?? 0)),
      card_class: cardClass(rows.reduce((sum, r) => sum + r.changed_files, 0)),
      connection: ctx.deps.tracker.name,
    }),
  );
  if (!finished.ok) return finished;
  // A repeat that records no new landing only keeps the card where it is.
  if (again && !finished.value) return alreadyLanded(ctx);
  const moved = await moveTo(ctx, "in_review");
  // The landing after a repair is not scored again, as before this card's change.
  if (again) return moved.ok ? ok({ kind: "merged" }) : moved;
  await judge(
    ctx,
    parts.flatMap((part, i) => {
      const row = rows[i] ?? unreachable();
      return shippedNothing(row)
        ? []
        : [{ key: part.key, git: part.ctx.git, commit: row.commit_sha }];
    }),
  );
  return moved.ok ? ok({ kind: "merged" }) : moved;
}

/** The ctx of one repo of the card: `own` for the repo this ship runs in. */
async function openPart(own: Ctx, member: ChangePart): Promise<Step<Ctx>> {
  const { req, deps, deadline } = own;
  // Each worktree must be a checkout of the repository the project names for its key.
  const path = req.repos?.[member.key];
  if (!inDir(req.cwd, member.repo)) {
    const at = {
      card: req.card,
      cwd: member.repo,
      repo: req.repo,
      ...reposOf(req),
      ...(path === undefined ? {} : { repositoryPath: path }),
    };
    return openCtx(at, deps, deadline, own.card);
  }
  if (path === undefined) return ok(own);
  const owned = await ownedBy(req, deps, deadline, own.git, path);
  return owned.ok ? ok(own) : owned;
}

/** One ctx per repo of the card, in the card's order. */
async function openParts(own: Ctx, members: readonly ChangePart[]): Promise<Step<Part[]>> {
  const { req } = own;
  const stored = fromLedger(req.card, await own.ledger.repoLandings(req.card));
  if (!stored.ok) return stored;
  // A call that ended between the ledger write and the local one left the local row behind.
  if (own.deps.ledger !== undefined)
    for (const row of stored.value) own.deps.store.recordRepoLanding(inputOf(row));
  const parts: Part[] = [];
  for (const member of members) {
    const landing = stored.value.find((row) => row.repo_key === member.key) ?? null;
    const opened = await openPart(own, member);
    if (!opened.ok) return opened;
    parts.push({ key: member.key, ctx: opened.value, landing });
  }
  if (parts.some((part) => part.ctx === own)) return ok(parts);
  return refuse(
    req.card,
    "no-verify-pass",
    `${req.cwd} is not at the base and tree of a recorded worktree of ${req.card}; run devd ship in the card's worktree`,
  );
}

/** One repo that passed the gate and the scan, ready to rebase and land. */
type Ready = {
  readonly part: Part;
  readonly key: Key;
  /** Null when the repo has no commit beyond its base: it lands nothing. */
  readonly message: string | null;
  readonly pr: PullRequest | null;
};

/** The gate, the squash and the scan of one repo that has not landed. */
async function preparePart(part: Part): Promise<Step<Ready>> {
  const { ctx } = part;
  let pr: PullRequest | null = null;
  if (ctx.config.ship_mode === "pr") {
    const found = await hostCall(ctx, "findPr", () => ctx.host.findPr(ctx.branch));
    if (!found.ok) return found;
    // A merged PR of an earlier head does not cover a commit added since.
    pr = found.value?.state === "merged" ? null : found.value;
  }
  const prepared = await prepare(ctx);
  if (!prepared.ok) return prepared;
  const { message } = prepared.value;
  const clean = message === null ? ok(undefined) : scan(ctx, message, pr);
  return clean.ok ? ok({ part, ...prepared.value, pr }) : clean;
}

/**
 * The repos of the card that have not landed, each past its gate. Nothing is pushed here. A
 * repo whose merge the host has not finished reporting ends the call with that outcome,
 * before the gate of any repo.
 */
async function prepareOpen(parts: readonly Part[]): Promise<Step<Ready[] | ShipOutcome>> {
  const open: Part[] = [];
  for (const part of parts) {
    const landed = await partLanded(part);
    if (!landed.ok) return landed;
    if (landed.value === false) open.push(part);
    else if (landed.value !== true && landed.value.kind !== "merged") return ok(landed.value);
  }
  const ready: Ready[] = [];
  for (const part of open) {
    const prepared = await preparePart(part);
    if (!prepared.ok) return prepared;
    ready.push(prepared.value);
  }
  return ok(ready);
}

/**
 * One step for a card of several repositories; null for a card of one repo. Every repo that
 * has not landed passes the gate, then every one is fetched and rebased, before any push: a
 * refusal or a rebase in one repo leaves every remote as it was. Then the repos land in the
 * card's order, and the call stops at the first that has not merged. A repeat continues
 * after the repos that landed. The landings are not atomic: a later push can still be
 * rejected.
 */
async function shipSeveral(own: Ctx): Promise<Step<ShipOutcome> | null> {
  const members = cardParts(own.deps.store, own.req.card);
  if (!members.ok) return refuse(own.req.card, "no-verify-pass", members.error);
  const repos = members.value;
  if (repos === null) return null;
  // One ship of the card at a time: a second call waits, then finds what the first landed.
  return withShipLock(own, `card ${own.deps.tracker.name} ${own.req.card}`, () =>
    shipParts(own, repos),
  );
}

/**
 * Fetches and, where the default branch moved, rebases each repo. Returns the fetched
 * default branch of each repo, or null when any repo was rebased.
 */
async function rebaseAll(steps: readonly Ready[]): Promise<Step<string[] | null>> {
  const mains: string[] = [];
  let rebased = false;
  for (const step of steps) {
    const moved = await fetchAndRebase(step.part.ctx, step.key);
    if (!moved.ok) return moved;
    rebased ||= moved.value.rebased;
    mains.push(moved.value.main);
  }
  return ok(rebased ? null : mains);
}

/**
 * The ready repos with no commit and those with one. A card with no commit in any ready
 * repo and no landed repo with a change refuses `empty`.
 */
function splitReady(
  own: Ctx,
  parts: readonly Part[],
  ready: readonly Ready[],
): Step<{ unchanged: Ready[]; changed: { step: Ready; message: string }[] }> {
  const unchanged = ready.filter((step) => step.message === null);
  const changed = ready.flatMap((step) =>
    step.message === null ? [] : [{ step, message: step.message }],
  );
  // A repo that `partLanded` found landed is not ready; its change is part of this card.
  const open = new Set(ready.map((step) => step.part));
  const landedPart = parts.some(
    (part) => !open.has(part) && part.landing !== null && !shippedNothing(part.landing),
  );
  if (changed.length === 0 && !landedPart)
    return refuse(own.req.card, "empty", "no repo of the card has a commit to ship");
  return ok({ unchanged, changed });
}

async function shipParts(own: Ctx, members: readonly ChangePart[]): Promise<Step<ShipOutcome>> {
  const parts = await openParts(own, members);
  return parts.ok ? landParts(own, parts.value) : parts;
}

async function landParts(own: Ctx, parts: readonly Part[]): Promise<Step<ShipOutcome>> {
  const ready = await prepareOpen(parts);
  if (!ready.ok) return ready;
  if (!Array.isArray(ready.value)) return ok(ready.value);
  const split = splitReady(own, parts, ready.value);
  if (!split.ok) return split;
  const { unchanged, changed } = split.value;
  // A repo with no change pushes nothing: it is not fetched or rebased.
  const moved = await rebaseAll(changed.map(({ step }) => step));
  if (!moved.ok) return moved;
  const mains = moved.value;
  if (mains === null) {
    const back = await moveTo(own, "in_progress");
    return back.ok ? ok({ kind: "rebased" }) : back;
  }
  const landed = await landAll(unchanged, changed, mains);
  return landed === null ? finishSeveral(own, parts) : landed;
}

/**
 * Writes the rows of the repos with no change, then lands the others in the card's order.
 * The rows come first: a later push that fails leaves no repo of the card without a row.
 * Null when every repo merged; else the outcome that stopped the call.
 */
async function landAll(
  unchanged: readonly Ready[],
  changed: readonly { step: Ready; message: string }[],
  mains: readonly string[],
): Promise<Step<ShipOutcome> | null> {
  for (const step of unchanged) {
    const saved = await noChangePart(step.part, step.key);
    if (!saved.ok) return saved;
  }
  for (const [i, { step, message }] of changed.entries()) {
    const landed = await landPart(step.part, step, message, mains[i] ?? unreachable());
    if (!landed.ok || landed.value.kind !== "merged") return landed;
  }
  return null;
}

/**
 * Work that already sits on the default branch: the branch head is the default branch tip,
 * and every criterion the Engineer proves holds a PASS proof recorded at that tip. Review
 * has no change to read, so the landing is recorded against the tip, as a normal landing
 * is, and the post-deploy verifier judges the card. Null when the card is not in that
 * state: a branch with a commit, or a criterion without a PASS proof at the tip, goes on
 * through the gates.
 */
async function landedOnMain(ctx: Ctx): Promise<Step<ShipOutcome> | null> {
  const stored = storedRecords(ctx.deps.store.criteriaOf(ctx.req.card));
  if (!stored.ok || stored.value.length === 0) return null;
  const ends = await withRepoLock(ctx, async () => {
    const fetched = fromVcs(ctx.req.card, await ctx.git.fetch());
    if (!fetched.ok) return fetched;
    const head = fromVcs(ctx.req.card, await ctx.git.revParse("HEAD^{commit}"));
    if (!head.ok) return head;
    const main = fromVcs(ctx.req.card, await ctx.git.resolve(defaultRef(ctx)));
    return main.ok ? ok({ head: head.value, tip: main.value }) : main;
  });
  if (!ends.ok) return ends;
  const { head, tip } = ends.value;
  if (tip === null || head !== tip) return null;
  const proofs = fromLedger(ctx.req.card, await ctx.ledger.cardProofs(ctx.req.card));
  if (!proofs.ok) return proofs;
  // A criterion of the verifier, or one that needs the deployed build, is judged after landing.
  const criteriaPass = stored.value
    .filter((c) => c.actor !== "verifier" && c.kind !== "post-deploy")
    .every(
      (c) =>
        proofRefusal(
          c.n,
          proofs.value.find((p) => p.criterion === c.n),
          tip,
          null,
        ) === null,
    );
  if (landingPath({ head, tip, criteriaPass }) !== "landed-on-main") return null;
  const finished = fromLedger(
    ctx.req.card,
    await ctx.ledger.finishLanding({
      card_id: ctx.cardId,
      commit: tip,
      repo: ctx.req.repo,
      merge_time: ctx.deps.clock.now(),
      card_class: "1-3",
      connection: ctx.deps.tracker.name,
    }),
  );
  return finished.ok ? alreadyLanded(ctx) : finished;
}

/**
 * The path a card takes to its landing. A branch that is the default branch tip, with its
 * criteria passing at that tip, has no change to review and lands against the tip. Any
 * other card keeps the full review.
 */
export function landingPath(input: {
  readonly head: string;
  readonly tip: string;
  readonly criteriaPass: boolean;
}): "landed-on-main" | "review" {
  return input.head === input.tip && input.criteriaPass ? "landed-on-main" : "review";
}

/** `prepare` for a card of one repo: a branch with no commit refuses. */
async function prepareOne(ctx: Ctx): Promise<Step<{ key: Key; message: string }>> {
  const ready = await prepare(ctx);
  if (!ready.ok) return ready;
  const { key, message } = ready.value;
  if (message === null) return refuse(ctx.req.card, "empty", "the branch has no commit to ship");
  return ok({ key, message });
}

/** The `repos` of a request as a field to spread; nothing when it has none. */
const reposOf = (req: ShipRequest): Pick<ShipRequest, "repos"> =>
  req.repos === undefined ? {} : { repos: req.repos };

/** The open repair card of the repo, from HQ on a worker; null when none or HQ did not say. */
async function repairCardOfRepo(ctx: Ctx, repo: string): Promise<string | null> {
  const hqRows = ctx.deps.incidents;
  if (hqRows === undefined) return repairCardOf(ctx.deps.store, repo);
  try {
    return (await hqRows.repairCard?.(repo)) ?? null;
  } catch {
    return null;
  }
}

/**
 * The named hold of a card that stands on a red base: an open incident of this repo whose
 * commit is the card's base, or a later descendant of it. A hold charges nothing.
 */
async function mainRedHold(ctx: Ctx, base: string): Promise<ShipOutcome | null> {
  const origin = await ctx.git.originUrl();
  if (!origin.ok || origin.value === null) return null;
  const key = origin.value;
  const hqRows = ctx.deps.incidents;
  // The repair card of this red base takes no hold: it lands while the incident is open.
  const repair = await repairCardOfRepo(ctx, key);
  if (repair !== null && repair === ctx.req.card) return null;
  const rows = async () => {
    if (hqRows === undefined) return ctx.deps.store.openBaseRed(key);
    try {
      return await hqRows.openRows(key);
    } catch (e) {
      ctx.deps.notice?.(
        `devd ship: HQ did not answer for incidents of a red main (${String(e)}); no main-red hold\n`,
      );
      return [];
    }
  };
  const covering = async () => {
    for (const row of await rows()) {
      const covered =
        row.base_commit === base ||
        (await ctx.git.isAncestor(base, row.base_commit).then((r) => r.ok && r.value));
      if (covered) return row;
    }
    return null;
  };
  let row = await covering();
  if (row === null) return null;
  // A machine with no tick ends the incident here, by the rule the tick applies on HQ.
  const seams = hqRows === undefined ? ctx.deps.baseRed : undefined;
  if (seams !== undefined && ctx.config.test !== undefined) {
    const exec = seams.exec ?? execOf(seams.env, ctx.deps.clock, ctx.deps.logger);
    await baseRedPass(ctx.deps.store, [
      repoWorld({
        store: ctx.deps.store,
        env: seams.env,
        clock: ctx.deps.clock,
        exec,
        key,
        root: ctx.git.root,
        testCmd: ctx.config.test,
        defaultBranch: ctx.config.default_branch,
        timeoutMs: seams.timeoutMs,
      }),
    ]);
    row = await covering();
  }
  if (row === null) return null;
  // The same record as a held verify: the release finds the card to tell from it.
  await eventsOf(ctx.deps).append(HELD_EVENT, {
    card: ctx.req.card,
    base,
    repo: key,
    incident: incidentId(row),
    checks: [row.check_id],
  });
  return { kind: "held", reason: "main-red", detail: holdText(row) };
}

async function attempt(
  req: ShipRequest,
  deps: ShipDeps,
  deadline: Deadline,
): Promise<Step<ShipOutcome>> {
  const opened = await openCtx(req, deps, deadline);
  if (!opened.ok) return opened;
  const ctx = opened.value;
  const cardId = CardId.parse(req.card);
  const several = await shipSeveral(ctx);
  if (several !== null) return several;
  const card = fromLedger(req.card, await ctx.ledger.getCard(cardId));
  if (!card.ok) return card;
  const row = card.value;
  const reused = row !== null && row.merge_time !== null ? await reuseMerged(ctx, row) : null;
  if (reused !== null) return reused;
  const earlier = await earlierLanding(ctx);
  if (!earlier.ok) return earlier;
  if (earlier.value.landed !== null) return earlier.value.landed;
  const onMain = await landedOnMain(ctx);
  if (onMain !== null) return onMain;
  const ready = await prepareOne(ctx);
  if (!ready.ok) return ready;
  const { key, message } = ready.value;
  const held = await mainRedHold(ctx, key.base);
  if (held !== null) return ok(held);
  const clean = scan(ctx, message, earlier.value.pr);
  if (!clean.ok) return clean;
  const step = await fetchAndRebase(ctx, key);
  if (!step.ok) return step;
  // Master moved before the push: the Engineer verifies the rebased tree again.
  if (step.value.rebased) return rebasedOutcome(ctx);
  return ctx.config.ship_mode === "direct"
    ? landDirect(ctx, key, step.value.main)
    : landPr(ctx, key, message, earlier.value.pr);
}

export type SyncDeps = Pick<
  ShipDeps,
  "git" | "store" | "reviews" | "lockDir" | "clock" | "startDeadline"
> &
  Partial<Pick<ShipDeps, "logger">>;

export type DefaultBranchMove = {
  readonly head: string;
  readonly base: string;
  readonly upstream: string;
};

async function defaultBranchMove(
  ctx: RebaseCtx,
  key: { readonly base: string; readonly head: string },
): Promise<Result<{ rebased: boolean; move?: DefaultBranchMove }, Refusal<ShipCode>>> {
  const main = fromVcs(ctx.req.card, await ctx.git.resolve(defaultRef(ctx)));
  if (!main.ok) return main;
  if (main.value === null)
    return refuse(ctx.req.card, "no-default-branch", `origin has no ${ctx.config.default_branch}`);
  return key.base === main.value
    ? ok({ rebased: false })
    : ok({
        rebased: false,
        move: { head: key.head, base: key.base, upstream: main.value },
      });
}

/**
 * Used by `devd verify`: fetches and, when the default branch moved, rebases the card
 * onto it with the step `devd ship` uses, so ship finds no move. Refuses with the ship
 * refusal. The card must have a clean worktree.
 */
export async function syncWithDefault(
  req: { readonly card: string; readonly cwd: string; readonly planOnly?: boolean },
  deps: SyncDeps,
  deadlineMs: number = SHIP_DEADLINE_MS,
): Promise<Result<{ rebased: boolean; move?: DefaultBranchMove }, Refusal<ShipCode>>> {
  const deadline = (deps.startDeadline ?? startDeadline)(deadlineMs);
  const git = fromVcs(req.card, await ShipGit.open(req.cwd, deps.git, deadline, req.card));
  if (!git.ok) return git;
  const config = loadRepoConfig(repoConfigPath(git.value.root, git.value.commonDir));
  if (!config.ok) return refuse(req.card, "repo-config", describeConfigError(config.error));
  const branch = fromVcs(req.card, await git.value.branch());
  if (!branch.ok) return branch;
  // Verify has always run on any checkout; only a card branch is moved.
  if (branch.value === null || branch.value === config.value.default_branch) {
    return ok({ rebased: false });
  }
  const ctx: RebaseCtx = {
    req: { card: req.card },
    deadline,
    git: git.value,
    config: config.value,
    deps,
  };
  // Without an origin there is no default branch to move, and ship cannot land either.
  const origin = fromVcs(req.card, await git.value.hasOrigin());
  if (!origin.ok) return origin;
  if (!origin.value) return ok({ rebased: false });
  // A fresh clone has no remote-tracking default branch until it fetches; the key needs one.
  const fetched = fromVcs(req.card, await git.value.fetch());
  if (!fetched.ok) return fetched;
  const key = await currentKey(ctx);
  if (!key.ok) return key;
  if (req.planOnly === true) return defaultBranchMove(ctx, key.value);
  const step = await fetchAndRebase(ctx, key.value);
  return step.ok ? ok({ rebased: step.value.rebased }) : step;
}

/**
 * One `devd ship` call. Each call moves the card one step on and returns within the
 * deadline with `rebased`, `pr-open`, `ci-pending`, `merged` or `refused <reason>`.
 * State lives in git, the code host and the store, so a repeated or restarted call
 * picks up where the last one stopped and never opens a second PR or lands twice.
 */
export async function shipCard(req: ShipRequest, deps: ShipDeps): Promise<ShipOutcome> {
  const deadline = (deps.startDeadline ?? startDeadline)(deps.deadlineMs);
  const started = deps.clock.now();
  const res = await attempt(req, deps, deadline);
  const outcome: ShipOutcome = res.ok
    ? res.value
    : {
        kind: "refused",
        reason: `${res.error.code}: ${res.error.detail}`,
        refusal: res.error,
      };
  await eventsOf(deps).append("ship.call", {
    card: req.card,
    outcome: outcome.kind,
    reason:
      outcome.kind === "refused"
        ? outcome.reason
        : outcome.kind === "held"
          ? `${outcome.reason}: ${outcome.detail}`
          : null,
    duration_ms: deps.clock.now() - started,
  });
  return outcome;
}
