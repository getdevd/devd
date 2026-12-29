import { storedRecords } from "../core/card-criteria.ts";
import { CardId, cardRef } from "../core/ids.ts";
import type { Logger } from "../core/log.ts";
import { assertNever, type Err, err, ok, type Result } from "../core/result.ts";
import type { EventRow, ExitReason, HandoffRow, SessionRow, WorktreeRow } from "../core/store.ts";
import type { LandingState } from "../flow/acceptance.ts";
import { repoEnvironment } from "../pmv/landed-env.ts";
import { membersWithoutVerdict } from "../pmv/members.ts";
import { isRehearsalSession } from "../pmv/rehearsal.ts";
import { onlyVerifierPostDeploy } from "../pmv/report.ts";
import type { LandedLedger } from "../ship/ledger.ts";
import { localLedger } from "../ship/ledger.ts";
import type { GitRunner } from "../vcs/git.ts";
import { openCriteria, stateRefusal } from "./done-readiness.ts";
import { captureEndedPane } from "./ended-pane.ts";
import { pushIsOfRepo } from "./landed-push.ts";
import { exit, type LifecycleDeps } from "./lifecycle.ts";
import { refOf, sessionAddress } from "./ref.ts";
import { describeSessionError, type SessionError } from "./runner.ts";
import { type SatisfiedReads, satisfiedCommit } from "./satisfied.ts";
import { hashSessionSecret, SESSION_SECRET_VARIABLE } from "./secret.ts";
import { HQ, sessionsLock } from "./spawn.ts";
import { engineerSession, firstAtRisk, removeWorktree } from "./worktrees.ts";

export type DoneRequest = {
  readonly card: string;
  /** The reason the Engineer is blocked; null for the success form. */
  readonly blocked: string | null;
  /** The id of the ask that `devd stuck` stored for the block: the stop waits for its reply. */
  readonly ask?: number;
  /** The caller's environment: DEVD_SESSION_ID names the session the call runs in. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /**
   * Finish a card whose requested behavior already exists, with no landing, once its
   * criteria are proved on the default branch tip (see `satisfiedCommit`).
   */
  readonly alreadySatisfied?: boolean;
};

/** The detached call an Engineer's own `devd done` started: `devd done-handoff <id>`. */
export type HandoffRequest = {
  readonly handoffId: string;
  /** The caller's environment: DEVD_SESSION_ID names the session the call runs in. */
  readonly env: Readonly<Record<string, string | undefined>>;
};

export type DoneDeps = LifecycleDeps & {
  readonly git: GitRunner;
  /** Names the devd home that keeps the saved panes; the process environment when unset. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Where a failed capture is logged; none is logged when unset. */
  readonly logger?: Logger;
  /** Where the landing facts live; unset, the local store. A worker passes HQ's. */
  readonly ledger?: LandedLedger;
  /** The repo's `pmv_environment` for a worktree; unset, read from its repo config. */
  readonly environmentOf?: SatisfiedReads["environmentOf"];
  /** Whether the environment runs a commit; unset, the finish refuses a post-deploy card. */
  readonly environmentShows?: SatisfiedReads["shows"];
  /**
   * Records a block on HQ: its `card.blocked` event and the session's exit reason. A worker
   * passes it; unset, the local store is HQ. A failure refuses the call, so a block that
   * HQ never saw does not end the session.
   */
  readonly blockOnHq?: (block: {
    readonly card: string;
    readonly session: string | null;
    readonly reason: string;
    readonly ask?: number;
  }) => Promise<Result<void, string>>;
  /**
   * Records the done on HQ: its `card.done` event, or `card.held` when `reason` says why the
   * check does not hold yet, and the session's exit reason. A worker passes it; unset, the
   * local store is HQ. A failure refuses the call, so a done that HQ never saw does not end
   * the session.
   */
  readonly doneOnHq?: (done: {
    readonly card: string;
    readonly session: string | null;
    readonly reason?: string;
    /** The commit an already-satisfied finish was proved on. */
    readonly satisfied?: string;
  }) => Promise<Result<void, string>>;
  /**
   * Runs once the `card.blocked` event is appended and before the session is stopped or
   * handed off, so work that must outlive the stop (a message to the parent) is not lost.
   * It must not throw: a failure is the callback's to report.
   */
  readonly afterRecord?: (block: {
    readonly card: string;
    readonly session: string | null;
    readonly reason: string;
  }) => Promise<void> | void;
};

/** The time one git call of the keep step may use. */
const KEEP_GIT_MS = 120_000;

const noLog: Logger = { log: () => {} };

const captureDeps = (deps: DoneDeps) => ({
  clock: deps.clock,
  logger: deps.logger ?? noLog,
  env: deps.env,
});

const ledgerOf = (deps: DoneDeps): LandedLedger => deps.ledger ?? localLedger(deps.store);

export type DoneOutcome =
  | {
      readonly kind: "done";
      /** The session devd stopped, or null when none was live. */
      readonly stopped: string | null;
      /** The worktree devd removed, or null when none was recorded. */
      readonly removed: string | null;
      readonly warnings: readonly string[];
    }
  | { readonly kind: "already-done" }
  | {
      /** The call ran inside the session it ends: a detached call stops it, then removes. */
      readonly kind: "handed-off";
      /** The handoff the detached call runs; its result events carry this id. */
      readonly handoffId: string;
      readonly form: "done" | "blocked";
      readonly session: string;
      /** The card's worktree, or null when none is recorded. */
      readonly worktree: string | null;
    }
  | {
      readonly kind: "blocked";
      readonly stopped: string | null;
      /** The worktree that is kept, or null when none was recorded. */
      readonly kept: string | null;
      readonly warnings: readonly string[];
    };

export type DoneError =
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "lock"; readonly detail: string }
  /** The handoff was used already: a replay, which must not mark the first call failed. */
  | { readonly kind: "used"; readonly reason: string }
  /** The handoff call runs inside the session it would stop. */
  | { readonly kind: "inside"; readonly reason: string }
  /** The call's session secret is missing or is not the handoff's session's. */
  | { readonly kind: "secret"; readonly reason: string }
  | { readonly kind: "session"; readonly error: SessionError }
  | { readonly kind: "worktree"; readonly detail: string };

export function describeDoneError(error: DoneError): string {
  switch (error.kind) {
    case "refused":
    case "used":
    case "inside":
    case "secret":
      return `refused: ${error.reason}`;
    case "lock":
      return `another devd session command is running: ${error.detail}`;
    case "session":
      return describeSessionError(error.error);
    case "worktree":
      return `could not remove the worktree: ${error.detail}`;
    default:
      return assertNever(error);
  }
}

type Ended = { readonly address: string; readonly warnings: readonly string[] };

/** The card's Engineer as the runner sees it now. */
type Observed = {
  /** The session when its process runs, else null. */
  readonly live: SessionRow | null;
  /** True when this call found the process ended and recorded the exit. */
  readonly exited: boolean;
  readonly warnings: readonly string[];
};

/**
 * Asks the runner whether the session's process still runs. One that has ended by
 * itself gets its exit recorded (no reason) now, before any card event is appended, so
 * an event this call appends never belongs to an attempt that had already ended. When a
 * `card.blocked` event of the attempt exists already, the store records `blocked`.
 */
async function observe(
  session: SessionRow | null,
  deps: DoneDeps,
): Promise<Result<Observed, DoneError>> {
  if (session === null || session.status === "gone")
    return ok({ live: null, exited: false, warnings: [] });
  const status = await deps.runner.status(refOf(session));
  if (!status.ok) return err({ kind: "session", error: status.error });
  if (status.value === "running") return ok({ live: session, exited: false, warnings: [] });
  await captureEndedPane(session, deps.runner, captureDeps(deps));
  const warning = await exit(session, null, deps);
  return ok({ live: null, exited: true, warnings: warning === null ? [] : [warning] });
}

/**
 * Ends the card's live Engineer: stops it through the runner, which frees its slot, and
 * only then records the exit with `reason`: `done` for the success form, `blocked` for the
 * block form. A stop that fails leaves the row live,
 * so the next call stops it again before it removes anything. Returns null when there
 * was nothing to end. Never called from inside the session it ends: see `handOff`.
 */
async function endSession(
  session: SessionRow | null,
  reason: Extract<ExitReason, "done" | "blocked">,
  deps: DoneDeps,
): Promise<Result<Ended | null, DoneError>> {
  if (session === null || session.status === "gone") return ok(null);
  await captureEndedPane(session, deps.runner, captureDeps(deps));
  const stopped = await deps.runner.stop(refOf(session));
  if (!stopped.ok) return err({ kind: "session", error: stopped.error });
  const warning = await exit(session, reason, deps);
  return ok({ address: sessionAddress(session), warnings: warning === null ? [] : [warning] });
}

type Env = Readonly<Record<string, string | undefined>>;

/** True when the call runs inside the live session, which a stop would end. */
function inside(session: SessionRow, env: Env): boolean {
  return session.status !== "gone" && env.DEVD_SESSION_ID === session.session_id;
}

/**
 * Hands the stop, and for the success form the removal, to a devd call that runs outside
 * the session: stopping the session ends this process too, which could die before the
 * removal. The handoff row binds that call to this session, its current attempt and the
 * form; the detached call gets only the handoff's id, and waits for the sessions lock
 * this call holds.
 */
async function handOff(
  card: string,
  session: SessionRow,
  form: "done" | "blocked",
  deps: DoneDeps,
): Promise<Result<DoneOutcome, DoneError>> {
  const handoffId = crypto.randomUUID();
  const event = latestOutcome(deps, card);
  if (event === null)
    return err({ kind: "refused", reason: `card ${card} has no card.done or card.blocked event` });
  deps.store.createHandoff({
    handoff_id: handoffId,
    card_id: card,
    session_id: session.session_id,
    attempt: deps.store.sessionAttempt(session.session_id),
    form,
    event_id: event.id,
  });
  const detached = await deps.runner.detach(["done-handoff", handoffId]);
  if (!detached.ok) return err({ kind: "session", error: detached.error });
  return ok({
    kind: "handed-off",
    handoffId,
    form,
    session: sessionAddress(session),
    worktree: deps.store.getWorktree(card, HQ)?.path ?? null,
  });
}

/** `devd stuck`: records why, ends the session and keeps the worktree and branch. */
async function block(req: DoneRequest, reason: string, deps: DoneDeps) {
  const { card } = req;
  const session = engineerSession(deps.store, card);
  const seen = await observe(session, deps);
  if (!seen.ok) return seen;
  if (deps.blockOnHq !== undefined) {
    const sent = await deps.blockOnHq({
      card,
      session: session?.session_id ?? null,
      reason,
      ...(req.ask === undefined ? {} : { ask: req.ask }),
    });
    if (!sent.ok)
      return err<DoneError>({
        kind: "refused",
        reason: `could not record the block on HQ, nothing was changed: ${sent.error}`,
      });
  }
  deps.store.appendEvent("card.blocked", {
    card,
    session: session?.session_id ?? null,
    reason,
  });
  if (deps.blockOnHq === undefined && session !== null && session !== undefined)
    deps.store.recordBlockedStop(session.session_id, card, reason, req.ask);
  await deps.afterRecord?.({ card, session: session?.session_id ?? null, reason });
  const { live } = seen.value;
  if (live !== null && inside(live, req.env)) return handOff(card, live, "blocked", deps);
  return endBlocked(card, seen.value, deps);
}

/** Ends the blocked card's session; the worktree and branch stay. */
async function endBlocked(
  card: string,
  seen: Observed,
  deps: DoneDeps,
): Promise<Result<DoneOutcome, DoneError>> {
  const ended = await endSession(seen.live, "blocked", deps);
  if (!ended.ok) return ended;
  return ok<DoneOutcome>({
    kind: "blocked",
    stopped: ended.value?.address ?? null,
    kept: deps.store.getWorktree(card, HQ)?.path ?? null,
    warnings: [...seen.warnings, ...(ended.value?.warnings ?? [])],
  });
}

/**
 * The card's latest `card.done`, `card.held` or `card.blocked` event: its latest completion
 * request.
 */
function latestOutcome(deps: DoneDeps, card: string): EventRow | null {
  const outcomes = deps.store
    .cardEvents(card)
    .filter((e) => e.kind === "card.done" || e.kind === "card.held" || e.kind === "card.blocked");
  return outcomes.at(-1) ?? null;
}

/** Whether the card has a merge time on the ledger, or the text of the failed HQ call. */
async function hasLanded(deps: DoneDeps, card: string): Promise<Result<boolean, string>> {
  const row = await ledgerOf(deps).getCard(CardId.parse(card));
  return row.ok ? ok((row.value?.merge_time ?? null) !== null) : row;
}

/**
 * Why the card's worktrees stay, or null. The owner's worktree is the one of the card's
 * first repo; after it is removed, a retry has no row to compare and removes the rest. The
 * landing names one repo, so work in another worktree that is not on its default branch
 * would be lost: nothing is stopped or removed.
 */
async function removalRefusal(
  card: string,
  owner: SessionRow | null,
  worktrees: readonly WorktreeRow[],
  deps: DoneDeps,
): Promise<DoneError | null> {
  const [firstKey] = deps.store.cardRepos(card);
  const own =
    firstKey === undefined
      ? (worktrees[0] ?? null)
      : (worktrees.find((w) => w.repo_key === firstKey) ?? null);
  if (own !== null && owner !== null && own.path !== owner.cwd)
    return {
      kind: "worktree",
      detail: `${own.path} is not the worktree of ${sessionAddress(owner)}; it is kept`,
    };
  const others = worktrees.filter((w) => w !== own);
  const risk = await firstAtRisk(card, others, deps.git);
  if (risk === null) return null;
  if (risk.kind === "git") return { kind: "worktree", detail: risk.detail };
  const work = [...risk.risk.changes, ...risk.risk.commits].join("; ");
  return {
    kind: "worktree",
    detail: `a second worktree of ${card} has work that is not on its default branch (${work}); every worktree is kept`,
  };
}

/**
 * Stops the session, then removes the worktree and branch, git running from the main
 * checkout. Only the worktree of `owner`, the session the request came for, is removed.
 * With `held`, nothing is removed: the card's landing has no PASS yet, and a send-back or a
 * reopen resumes in the kept worktree (see `keepAtLanding`).
 */
async function endAndRemove(
  card: string,
  owner: SessionRow | null,
  seen: Observed,
  changed: boolean,
  held: boolean,
  deps: DoneDeps,
): Promise<Result<DoneOutcome, DoneError>> {
  const worktrees = deps.store.worktreesOf(card, HQ);
  if (held) {
    const ended = await endSession(seen.live, "done", deps);
    if (!ended.ok) return ended;
    return ok({
      kind: "done",
      stopped: ended.value?.address ?? null,
      removed: null,
      warnings: [
        ...seen.warnings,
        ...(ended.value?.warnings ?? []),
        ...(await keepAtLanding(card, worktrees, deps)),
      ],
    });
  }
  const refusal = await removalRefusal(card, owner, worktrees, deps);
  if (refusal !== null) return err(refusal);
  const ended = await endSession(seen.live, "done", deps);
  if (!ended.ok) return ended;
  // Each removal forgets its own row only: a worktree that fails keeps its row.
  for (const w of worktrees) {
    const removed = await removeWorktree(w, deps.store, deps.git);
    if (!removed.ok) return err({ kind: "worktree", detail: removed.error });
  }
  if (!changed && !seen.exited && ended.value === null && worktrees.length === 0)
    return ok({ kind: "already-done" });
  return ok({
    kind: "done",
    stopped: ended.value?.address ?? null,
    removed: worktrees.length === 0 ? null : worktrees.map((w) => w.path).join(", "),
    warnings: [...seen.warnings, ...(ended.value?.warnings ?? [])],
  });
}

/**
 * After the session of a held card ends: the worktree that holds the landing's pushed commit
 * is fetched and reset to the landed commit, so its branch is an ancestor of the default
 * branch and a follow-up starts from the landed code. A squash lands as another commit than
 * the one pushed, so the fetch comes first. It is done only when the worktree is clean and
 * its head is the pushed commit. Otherwise the worktree stays as it is, with a warning that
 * names its path. The worktrees of other repos of the card are not changed.
 */
async function keepAtLanding(
  card: string,
  worktrees: readonly WorktreeRow[],
  deps: DoneDeps,
): Promise<string[]> {
  const landing = deps.store.newestLandingLenient(card);
  const members = deps.store.cardRepos(card);
  const want = {
    key: landing?.repos?.[0]?.repo_key ?? members[0],
    path: landing?.repo ?? "",
    cardRepos: members.length,
  };
  const pushed = deps.store
    .cardEventsOfKind(card, "ship.pushed")
    .filter(
      (e) =>
        e.id < (landing?.id ?? 0) &&
        ((want.key === undefined && landing?.repo === undefined) || pushIsOfRepo(e.data, want)),
    )
    .at(-1)?.data.commit;
  if (landing === null || typeof pushed !== "string" || worktrees.length === 0) return [];
  const run = async (cwd: string, args: string[]) => {
    const res = await deps.git({ cwd, args, timeoutMs: KEEP_GIT_MS });
    if (!res.ok) return err(res.error);
    const { exitCode, stdout, stderr } = res.value;
    return exitCode === 0 ? ok(stdout.trim()) : err(stderr.trim() || `exit ${exitCode}`);
  };
  const heads = await Promise.all(worktrees.map((w) => run(w.path, ["rev-parse", "HEAD"])));
  const at = heads.findIndex((h) => h.ok && h.value === pushed);
  const target = worktrees[at] ?? worktrees[0];
  if (target === undefined) return [];
  const kept = (why: string) => [`worktree ${target.path} is kept as it is: ${why}`];
  if (at < 0) return kept("its head is not the commit that devd ship pushed");
  const status = await run(target.path, ["status", "--porcelain"]);
  if (!status.ok) return kept(`its state could not be read: ${status.error}`);
  if (status.value !== "") return kept("it has uncommitted changes");
  const landed =
    landing.repos?.find((r) => r.repo_key === target.repo_key)?.commit_sha ?? landing.commit;
  if (landed === null) return kept("the landing names no commit");
  const fetched = await run(target.path, ["fetch", "--quiet", "origin"]);
  if (!fetched.ok) return kept(`the fetch failed: ${fetched.error}`);
  const reset = await run(target.path, ["reset", "--hard", "--quiet", landed]);
  return reset.ok ? [] : kept(`the reset to the landed commit failed: ${reset.error}`);
}

/**
 * The success form, once the card has landed: each step runs only when it has not run yet.
 * `held` is why the card's post-merge check does not hold yet, or null. A held card gets no
 * `card.done`: the session still ends, but the worktree, branch and row stay (see
 * `keepAtLanding`), since the check runs only after the Engineer stops and a failed check
 * sends the card back to it. The tick moves the card to Done once the check passes.
 */
async function finish(
  req: DoneRequest,
  held: string | null,
  alreadyDone: boolean,
  deps: DoneDeps,
  satisfied: string | null = null,
): Promise<Result<DoneOutcome, DoneError>> {
  const { card } = req;
  const session = engineerSession(deps.store, card);
  const seen = await observe(session, deps);
  if (!seen.ok) return seen;
  // Both ledgers hold the done: nothing to record. One that lacks it gets it from the retry.
  const recorded =
    alreadyDone && deps.store.hasCardDone(card)
      ? ok(false)
      : await recordFinish(card, session?.session_id ?? null, held, deps, satisfied);
  if (!recorded.ok) return recorded;
  const changed = recorded.value;
  const { live } = seen.value;
  if (live !== null && inside(live, req.env)) return handOff(card, live, "done", deps);
  const ended = await endAndRemove(card, session, seen.value, changed, held !== null, deps);
  return ended.ok && held !== null ? ok(heldOutcome(ended.value, card, held)) : ended;
}

/** A held card's outcome: never `already-done`, and it names why the card stays open. */
function heldOutcome(value: DoneOutcome, card: string, why: string): DoneOutcome {
  const noWarnings: readonly string[] = [];
  const base =
    value.kind === "done" ? value : { stopped: null, removed: null, warnings: noWarnings };
  return { kind: "done", ...base, warnings: [...base.warnings, heldWarning(card, why)] };
}

/**
 * Records the outcome on HQ, then here: `card.done`, or `card.held` with the reason. A held
 * card's session exit still reaches HQ, so HQ does not read it as a crash.
 */
async function recordFinish(
  card: string,
  session: string | null,
  held: string | null,
  deps: DoneDeps,
  satisfied: string | null,
): Promise<Result<true, DoneError>> {
  const outcome =
    held !== null
      ? { card, session, reason: held }
      : satisfied !== null
        ? { card, session, satisfied }
        : { card, session };
  const sent = deps.doneOnHq === undefined ? ok(undefined) : await deps.doneOnHq(outcome);
  if (!sent.ok)
    return err({
      kind: "refused",
      reason: `could not record the done on HQ, nothing was changed: ${sent.error}`,
    });
  // A done that this machine already holds is not written twice: only HQ lacked it.
  if (held !== null || !deps.store.hasCardDone(card))
    deps.store.appendEvent(held === null ? "card.done" : "card.held", outcome);
  return ok(true);
}

const heldWarning = (card: string, why: string) =>
  `card ${card} stays open until its post-merge check passes: ${why}`;

/**
 * The already-satisfied form: the card needs no landing because the requested behavior is on
 * the default branch tip. The proofs and the worktree are read before anything is written, so
 * a refusal changes nothing. A card whose outcome is recorded needs no new read: the call
 * only finishes the steps that have not run, and with none left reports `already-done`.
 */
async function satisfy(req: DoneRequest, deps: DoneDeps): Promise<Result<DoneOutcome, DoneError>> {
  const { card } = req;
  if (deps.store.hasCardSatisfied(card)) return finish(req, null, true, deps);
  const commit = await satisfiedCommit(card, {
    store: deps.store,
    git: deps.git,
    ledger: ledgerOf(deps),
    environmentOf: deps.environmentOf ?? repoEnvironment,
    shows: deps.environmentShows ?? (async () => "unknown"),
  });
  if (!commit.ok) return err({ kind: "refused", reason: commit.error });
  return finish(req, null, false, deps, commit.value);
}

/** True when the stored criteria of `card` leave only post-deploy criteria of the verifier. */
function verifierOnly(deps: DoneDeps, card: string): boolean {
  const stored = storedRecords(deps.store.criteriaOf(card));
  return stored.ok && onlyVerifierPostDeploy(stored.value);
}

/**
 * What the caller's read of the repo config of the card's worktree shows now: no `pmv_environment`.
 * It is read only when the card has stored merge evidence; an unreadable config is not "none".
 */
function noEnvironment(
  card: string,
  state: LandingState,
  deps: DoneDeps,
): { noEnvironmentNow: boolean } {
  if (state.merge !== true) return { noEnvironmentNow: false };
  const cwd = deps.store.getWorktree(card, HQ)?.path;
  if (cwd === undefined) return { noEnvironmentNow: false };
  const environment = (deps.environmentOf ?? repoEnvironment)(cwd);
  return { noEnvironmentNow: environment.ok && environment.value === undefined };
}

/** Read the landing and post-merge gates before ending an Engineer. */
export async function readDoneLanding(
  card: string,
  deps: DoneDeps,
): Promise<Result<{ held: string | null; alreadyDone: boolean }, DoneError>> {
  const landed = await hasLanded(deps, card);
  if (!landed.ok) return err({ kind: "refused", reason: landed.error });
  if (!landed.value)
    return err({
      kind: "refused",
      reason: `card ${card} has not landed (no merge time); run devd ship ${card} until it prints merged`,
    });
  const state = await ledgerOf(deps).landingState(CardId.parse(card));
  if (!state.ok) return err({ kind: "refused", reason: state.error });
  const alreadyDone = state.value.done;
  const open = alreadyDone ? [] : openCriteria(state.value);
  if (open.length > 0)
    return err({
      kind: "refused",
      reason: `card ${card} has open failures at criteria ${open.join(", ")}; make the next landing, or run devd stuck "<why>"`,
    });
  // No verdict and only verifier post-deploy criteria left: the verifier owns the rest, so the
  // Engineer finishes with `card.done` and the card stays verifying.
  const waits = state.value.verdict === null && verifierOnly(deps, card);
  const held =
    alreadyDone || waits
      ? null
      : stateRefusal(state.value, card, noEnvironment(card, state.value, deps));
  return ok({ held, alreadyDone });
}

/** A rehearsal session is not the live check: it reports with devd pmv report, ends its turn and never runs done. */
function rehearsalRefusal(req: DoneRequest, deps: DoneDeps): Err<DoneError> | null {
  const id = req.env.DEVD_SESSION_ID;
  if (id === undefined || id === "" || !isRehearsalSession(deps.store, id)) return null;
  return err({
    kind: "refused",
    reason:
      "a rehearsal session does not run devd done: report with devd pmv report and end your turn",
  });
}

/**
 * A verifier session of a release cannot end while a card of its batch has no verdict. Reads only:
 * nothing is written. A session with no batch, and a call from any other session, are not held.
 */
function releaseRefusal(req: DoneRequest, deps: DoneDeps): Err<DoneError> | null {
  const id = req.env.DEVD_SESSION_ID;
  // The caller's own session; with none named, the card's session that this call would end.
  const row =
    id !== undefined && id !== ""
      ? deps.store.getSession(id)
      : engineerSession(deps.store, req.card);
  if (row === null || row.verifier !== true) return null;
  const cards = membersWithoutVerdict(deps.store, row);
  if (cards.length === 0) return null;
  return err({
    kind: "refused",
    reason: `the release session has no verdict for ${cards.join(", ")}; report each with devd pmv report`,
  });
}

/**
 * `devd done`: finishes a card that `devd ship` has landed. Refused, with nothing
 * changed, while the card's row has no merge time. A card that landed in direct mode with
 * no holding `devd pmv` verdict for the landed commit gets no `card.done` (see `finish`).
 * Otherwise it appends `card.done`,
 * ends the Engineer (exit reason `done`) and removes the worktree and local branch, git
 * running from the main checkout. Each step runs only when it has not run yet, so a call
 * that was cut short is finished by the next one, and a call with nothing left to do
 * reports `already-done`. With `blocked`, see `block`. Run inside the card's own Engineer,
 * it hands the stop and the removal to a detached call (see `handOff`).
 */
export async function doneCard(
  req: DoneRequest,
  deps: DoneDeps,
): Promise<Result<DoneOutcome, DoneError>> {
  const lock = await sessionsLock(deps);
  if (!lock.ok) return err({ kind: "lock", detail: lock.error });
  try {
    const { card } = req;
    const rehearsal = rehearsalRefusal(req, deps);
    if (rehearsal !== null) return rehearsal;
    if (req.blocked !== null) return await block(req, req.blocked, deps);
    const pending = releaseRefusal(req, deps);
    if (pending !== null) return pending;
    if (req.alreadySatisfied === true) return await satisfy(req, deps);
    const landing = await readDoneLanding(card, deps);
    if (!landing.ok) return landing;
    return await finish(req, landing.value.held, landing.value.alreadyDone, deps);
  } finally {
    lock.value.release();
  }
}

/**
 * The detached call proves it is the session it ends: its secret must hash to the stored hash
 * of that session. A session with no stored hash is refused. The secret is never
 * named in the reason.
 */
function secretRefusal(handoff: HandoffRow, env: Env, deps: DoneDeps): DoneError | null {
  if (provesSession(handoff, env, deps.store)) return null;
  return {
    kind: "secret",
    reason: `${SESSION_SECRET_VARIABLE} does not match session ${handoff.session_id}`,
  };
}

/**
 * True when the call's secret hashes to the stored hash of the handoff's session. A session
 * with no stored hash is refused. A call that does not prove the session must
 * not write: not even the event that marks the real handoff failed.
 */
export function provesSession(handoff: HandoffRow, env: Env, store: DoneDeps["store"]): boolean {
  const stored = store.sessionSecretHash(handoff.session_id);
  if (stored === null) return false;
  const secret = env[SESSION_SECRET_VARIABLE];
  return secret !== undefined && secret !== "" && hashSessionSecret(secret) === stored;
}

/** Why the handoff may not run now, or null when it may. Reads only. */
async function handoffRefusal(
  handoff: HandoffRow | null,
  id: string,
  env: Env,
  deps: DoneDeps,
): Promise<DoneError | null> {
  const refused = (reason: string): DoneError => ({ kind: "refused", reason });
  if (handoff === null) return refused(`no such handoff ${id}`);
  if (handoff.used_at !== null) return { kind: "used", reason: `handoff ${id} was already used` };
  const session = deps.store.getSession(handoff.session_id);
  if (session === null) return refused(`handoff ${id} names an unknown session`);
  if (inside(session, env))
    return {
      kind: "inside",
      reason: `handoff ${id} runs inside the session it would stop; only the detached call may run it`,
    };
  if (engineerSession(deps.store, handoff.card_id)?.session_id !== session.session_id)
    return refused(
      `${sessionAddress(session)} is no longer card ${handoff.card_id}'s latest Engineer; handoff ${id} is stale`,
    );
  if (deps.store.sessionAttempt(session.session_id) !== handoff.attempt)
    return refused(`${sessionAddress(session)} was resumed after handoff ${id}; it is stale`);
  if (latestOutcome(deps, handoff.card_id)?.id !== handoff.event_id)
    return refused(
      `a later card.done or card.blocked for card ${handoff.card_id} superseded handoff ${id}`,
    );
  if (deps.store.latestHandoff(handoff.card_id)?.handoff_id !== handoff.handoff_id)
    return refused(`a newer handoff for card ${handoff.card_id} superseded handoff ${id}`);
  if (handoff.form === "done" && !deps.store.hasCardSatisfied(handoff.card_id)) {
    const landed = await hasLanded(deps, handoff.card_id);
    if (!landed.ok) return refused(landed.error);
    if (!landed.value) return refused(`card ${handoff.card_id} has not landed`);
  }
  return null;
}

/**
 * `devd done-handoff <id>`: the detached call an Engineer's own `devd done` started.
 * Checked before it changes anything: the handoff must exist, be unused, not run inside
 * its session; its session must still be the card's latest Engineer and not resumed
 * since; and no later completion request (a `card.done` or `card.blocked` event, or a
 * newer handoff) may have superseded it. It is then used once:
 * it stops the session, and for the `done` form removes the worktree and branch after.
 * The `blocked` form never removes anything.
 */
export async function runHandoff(
  req: HandoffRequest,
  deps: DoneDeps,
): Promise<Result<{ readonly card: string; readonly outcome: DoneOutcome }, DoneError>> {
  const lock = await sessionsLock(deps);
  if (!lock.ok) return err({ kind: "lock", detail: lock.error });
  try {
    const handoff = deps.store.getHandoff(req.handoffId);
    const refused = await handoffRefusal(handoff, req.handoffId, req.env, deps);
    if (refused !== null) return err(refused);
    const unproven = handoff === null ? null : secretRefusal(handoff, req.env, deps);
    if (unproven !== null) return err(unproven);
    if (handoff === null || !deps.store.useHandoff(handoff.handoff_id))
      return err({ kind: "used", reason: `handoff ${req.handoffId} was already used` });
    const card = cardRef(handoff.card_id);
    const session = deps.store.getSession(handoff.session_id);
    const seen = await observe(session, deps);
    if (!seen.ok) return seen;
    const outcome =
      handoff.form === "blocked"
        ? await endBlocked(card, seen.value, deps)
        : await endAndRemove(
            card,
            session,
            seen.value,
            true,
            latestOutcome(deps, handoff.card_id)?.kind === "card.held",
            deps,
          );
    return outcome.ok ? ok({ card, outcome: outcome.value }) : outcome;
  } finally {
    lock.value.release();
  }
}
