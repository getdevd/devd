import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { readCriteria } from "../core/card-criteria.ts";
import { describeDecidedError, noCriteriaRefusal, parseDecided } from "../core/card-sections.ts";
import {
  type Config,
  describeConfigError,
  devdHome,
  HQ_MACHINE,
  loadConfig,
  projectTeams,
} from "../core/config.ts";
import { CardRef, trackerIdOf } from "../core/ids.ts";
import { JsonlFileLogger, type Logger } from "../core/log.ts";
import { formatRefusal, NONE, type Refusal, type RefusalEntry, refusal } from "../core/refusal.ts";
import { assertNever, err, ok, type Result } from "../core/result.ts";
import { mayActAs } from "../core/role-rank.ts";
import { type RunDeps, run } from "../core/run.ts";
import { evidenceApproval } from "../core/spec-evidence.ts";
import {
  describeStoreError,
  evidenceQuote,
  type FindingReplyKind,
  noReplyTarget,
  REPLY_REASON_MAX,
  replyTargets,
  Store,
  type StoreOpenHooks,
} from "../core/store.ts";
import { arbiterFor } from "../gates/review/arbiter.ts";
import { cardKeyOf, cardParts } from "../gates/review/card-key.ts";
import type { ChangePart } from "../gates/review/change.ts";
import { fallbackReviewer } from "../gates/review/fallback.ts";
import {
  type CapRaised,
  capTargetRefusal,
  cardTextRefusal,
  describeLedgerError,
  describeReviewError,
  HqLedgerError,
  type ReviewDeps,
  type ReviewLedger,
  type ReviewOutcome,
  type ReviewRequest,
  raiseCapBy,
  runReview,
} from "../gates/review/gate.ts";
import { type CapReport, capReport, reportText } from "../gates/review/report.ts";
import { scopeMatches } from "../gates/review/settle.ts";
import { issueHqKey } from "../messages/address.ts";
import {
  frameOf,
  Gate,
  gateRehearsal,
  gateText,
  liveChecks,
  type RehearsalCommit,
  rehearsalRef,
  reviewNotes,
  runPaths,
  scopedPath,
  stampOf,
} from "../pmv/rehearsal.ts";
import { CODEX_ENGINEER_VARIABLE } from "../sessions/runner.ts";
import { ScopeUnreadable, scopeMismatch } from "../tick/rules.ts";
import {
  branchPathsOf,
  clearScopeHold,
  currentPartsPaths,
  scopeMismatchLine,
} from "../tick/scope.ts";
import { type CardAccess, describeCardError, openCardAccess } from "../trackers/cards.ts";
import { readCardText } from "../trackers/pending.ts";
import { moveStageVia } from "../trackers/stage.ts";
import { parseCommand, parseFlags } from "./args.ts";
import { publishBeforeCodexGate } from "./codex-engineer-gate.ts";
import {
  type CliDeps,
  EXIT_FAIL,
  EXIT_OK,
  EXIT_RETRY,
  EXIT_REVIEW_CAP_REACHED,
  EXIT_REVIEW_NO_VERDICT,
  EXIT_REVIEW_NO_VERDICT_LIMIT,
  EXIT_REVIEW_RATE_LIMITED,
  EXIT_USAGE,
  noticeOf,
  reportFailure,
} from "./deps.ts";
import { holdAtBoundary } from "./handoff.ts";
import { hqCallOf, hqStore, keyedWorkerCall } from "./hq-call.ts";
import { HQ_OPS } from "./hq-ops.ts";
import { fallbackNoticeOf } from "./hq-review-ledger.ts";
import {
  eventsOf,
  reviewLedgerOf,
  reviewSettingsOf,
  reviewSlotsOf,
  storeHooksOf,
} from "./ledger-of.ts";
import { reviewSpecCommand, specDecideCommand } from "./review-spec.ts";
import { hasSpecEvidence } from "./review-spec-evidence.ts";
import { sessionProject } from "./session-project.ts";
import { cliTransport } from "./spawn.ts";

const USAGE = `usage: devd review --card <id> [--project <name>] [--base <branch>] [--repo <dir>] [--json]
       devd review raise-cap <id> [--to <n>] [--project <name>]
       devd review reset-attempts <id>
       devd review waive <card> <finding-id> --reason <text> [--evidence "<file:line quoted text>" --check <cmd>]
       devd review reply --card <id> --finding <id> (--fixed <commit> | --decided-by <D id> | --disputed <reason>) [--repo <dir>] [--project <name>]
       devd review report --card <id> [--project <name>] [--json]
       devd review spec [<file>] --card <id> [--project <name>] [--evidence-env <name>] [--out <path>]
       devd review spec-decide <card> --choice <split|scope|waive|owner> --reason <text> [--finding E<n>]

  --card <id>    review the committed change at HEAD against the card's goal. Inside a devd
                 session (no tracker key) the card text devd spawn saved is used, and the
                 card move is stored for devd sessions to apply
  --base <branch>  the default branch: HEAD is diffed against its merge base with
                   origin/<branch>, or <branch> when there is no origin copy
                   (default: the repo config's default_branch, else main), as devd verify does
  --repo <dir>     the repo to review (default: the current directory)
  raise-cap      run it on HQ: allow three more rounds in the budget the card is in (fix rounds, or
                 rebase-review rounds after devd ship rebased it); up to 30 rounds in all
  reset-attempts set the count of review calls that ended without a verdict back to 0
  waive          a TL, an EM or the owner waives one blocking finding, with a reason (up to 500
                 characters); an Engineer session cannot. When that clears every blocking
                 blocker and major finding of the latest FAIL, the review for that base and
                 tree passes. A TL or EM session also gives --evidence "<file>:<line> <quoted
                 text>" and --check <cmd>: the command runs with sh -c here (30 s) and must
                 exit 0 without the quoted text in its output. That waiver counts toward a
                 PASS only after a re-check keeps it. Exit 0, or 2 when refused
  reply          the Engineer answers one blocking finding of the latest review: --fixed with a
                 commit that is an ancestor of HEAD, --decided-by with a Decided entry whose scope
                 covers the finding's file, or --disputed with a reason (up to 500 characters).
                 Exit 0, or 2 when refused
  report         print the surviving blocking findings of the card, ranked, with the parked,
                 decided, waived and overridden ones. Read-only; exit 0
  spec <file>    review a draft card text before an engineer builds it. Normal cards get
                 3 rounds by default, configurable with spec.rounds; cards filed from a
                 follow-up get 3 rounds. A PASS does not reset the count; at the cap a
                 decision is requested. No card change. Each reply is stored per card and
                 the next review of the card gets it; an
                 unchanged draft after a FAIL is refused. With --out the reply is written
                 to <path>. Exit 0 on VERDICT: PASS, else 1

  spec-decide    when a spec review reaches its cap, devd sends the open findings to the EM, or
                 to the TL when no EM runs. That EM, TL or the owner decides once: split the
                 card, change its scope or criteria, waive one named finding (--finding), or
                 ask the owner. After split, scope or waive, one final review runs. Exit 0, or
                 2 when refused

After devd ship rebases a card, its reviews use 10 rebase-review rounds instead of fix rounds
(raise-cap adds to that budget then).

exit codes: 0 PASS, 1 FAIL, 2 usage, ${EXIT_REVIEW_CAP_REACHED} round or rebase-review cap reached,
            or no PASS devd verify result (run devd verify first), ${EXIT_REVIEW_NO_VERDICT_LIMIT} attempts without a verdict used up,
            ${EXIT_REVIEW_NO_VERDICT} this call ended without a verdict,
            ${EXIT_REVIEW_RATE_LIMITED} the review model rate limited this call; no attempt or round was used
`;

const ReviewFlags = z.strictObject({
  card: CardRef,
  project: z.string().min(1).optional(),
  base: z.string().min(1).optional(),
  repo: z.string().min(1).optional(),
  json: z.boolean().optional(),
});

type Output = { readonly code: number; readonly json: unknown; readonly text: string };

/** Every reason a review call refuses, as a stable code. */
type ReviewCode =
  | "cap-reached"
  | "rebase-cap-reached"
  | "no-verify-pass"
  | "no-verdict-limit"
  | "same-tree"
  | "extra-file-no-reason"
  | "extra-file-protected";

const CapRaisedReply = z.strictObject({
  budget: z.enum(["fix", "rebase"]),
  applied: z.number().int().nonnegative(),
  cap: z.number().int().positive(),
  refused: z.string().optional(),
  landed: z.string().optional(),
  scope: z.array(z.string()).optional(),
  unread: z.boolean().optional(),
});

const CAP_REACHED_NEXT =
  "run devd stuck once and end your turn; do not run devd review again until the cap is raised";
const REPORT_BLOCKED = "report the card as blocked to the TL";

/** What is valid and what to run next, for each code. */
const REVIEW_REFUSALS: Readonly<Record<ReviewCode, RefusalEntry>> = {
  "cap-reached": {
    cause: "review.cap-reached",
    remedy: NONE,
    valid: "a card inside its fix-round cap",
    next: CAP_REACHED_NEXT,
  },
  "rebase-cap-reached": {
    cause: "review.rebase-cap-reached",
    remedy: NONE,
    valid: "a card inside its rebase-review cap",
    next: (at) => `ask the TL to run devd review raise-cap ${at.card}, or ${REPORT_BLOCKED}`,
  },
  "no-verify-pass": {
    cause: "review.no-verify-pass",
    remedy: NONE,
    valid: "a PASS devd verify result for this base and tree",
    next: (at) => `run devd verify in this worktree, then devd review --card ${at.card} again`,
  },
  "same-tree": {
    cause: "review.same-tree",
    remedy: NONE,
    valid: "a changed tree, or a finding reply or waiver newer than the last FAIL round",
    next: (at) =>
      `change the code, or run devd review reply --card ${at.card} --finding <id>, then devd review again`,
  },
  "extra-file-no-reason": {
    cause: "review.extra-file-no-reason",
    remedy: NONE,
    valid: "a branch whose extra files each have an Extra-file line with a reason",
    next: "add one line `Extra-file: <path> - <why the card needs it>` for each file to a commit message of the branch, then run devd review again",
  },
  "extra-file-protected": {
    cause: "review.extra-file-protected",
    remedy: NONE,
    valid: "a branch with no protected file outside the card's Decided scopes",
    next: (at) =>
      `ask the TL with devd stuck; the TL allows the file with a Decided scope line and a spec review (card ${at.card}); a reason line does not allow it`,
  },
  "no-verdict-limit": {
    cause: "review.no-verdict-limit",
    remedy: NONE,
    valid: "a review call that ends with a verdict",
    next: `${REPORT_BLOCKED}; raise-cap does not reset this count`,
  },
};

/** The refusal's text, and the keys it adds to a JSON output. */
function refusalParts(
  card: string,
  code: ReviewCode,
  detail: string,
): { text: string; keys: Refusal<ReviewCode> } {
  const r = refusal(REVIEW_REFUSALS, code, detail, { card });
  return { text: `refused ${formatRefusal(r)}`, keys: r };
}

/** The output of a refusal for extra files: it names the files and the next step. */
function extraFileRefusalOutput(
  card: string,
  r: {
    readonly kind: "extra-file-no-reason" | "extra-file-protected";
    readonly files: readonly string[];
  },
): Output {
  const why =
    r.kind === "extra-file-protected"
      ? "protected extra files (a safety check, a secret or a production setting)"
      : "extra files with no reason";
  const parts = refusalParts(card, r.kind, `${why}: ${r.files.join(", ")}`);
  return {
    code: EXIT_REVIEW_CAP_REACHED,
    json: { outcome: "refused", card, reason: r.kind, files: r.files, ...parts.keys },
    text: parts.text,
  };
}

/** The output of a refusal at the review cap; it points at `devd review report`. */
function capRefusalOutput(
  card: string,
  r: {
    readonly kind: "cap-reached" | "rebase-cap-reached";
    readonly roundsUsed: number;
    readonly cap: number;
  },
  surviving: number | null,
): Output {
  const reportHint = `run devd review report --card ${card}`;
  const rounds = r.kind === "cap-reached" ? "fix rounds" : "rebase-review rounds";
  const parts = refusalParts(card, r.kind, `all ${r.cap} ${rounds} are used`);
  return {
    code: EXIT_REVIEW_CAP_REACHED,
    json: {
      outcome: "refused",
      card,
      reason: r.kind,
      rounds_used: r.roundsUsed,
      cap: r.cap,
      ...(surviving === null ? {} : { surviving }),
      report: reportHint,
      ...parts.keys,
    },
    text: [
      r.kind === "cap-reached" ? `refused cap-reached: ${CAP_REACHED_NEXT}` : parts.text,
      ...(surviving === null ? [] : [`surviving: ${surviving}`]),
      reportHint,
    ].join("\n"),
  };
}

/**
 * The one-line reason of a review that did not pass: for a FAIL verdict, the problem of the
 * first blocking finding, without the round counter; else the first line of the printed text.
 * Empty for a pass, which records no reason.
 */
function failureReason(outcome: ReviewOutcome, output: Output): string {
  if (output.code === EXIT_OK) return "";
  if (outcome.kind !== "verdict") return output.text;
  const first = outcome.verdict.findings.find((f) => f.disposition === "blocking");
  return first === undefined ? "FAIL" : `FAIL: ${first.problem}`;
}

/** The output of a refusal that used no round, by its kind. */
function refusedOutput(
  card: string,
  r: Extract<ReviewOutcome, { kind: "refused" }>["refusal"],
  surviving: number | null,
): Output {
  if (r.kind === "cap-reached" || r.kind === "rebase-cap-reached") {
    return capRefusalOutput(card, r, surviving);
  }
  if (r.kind === "no-verify-pass") {
    const where = verifyKeyText(r);
    const parts = refusalParts(
      card,
      r.kind,
      `no PASS devd verify result for ${where}; run devd verify`,
    );
    return {
      code: EXIT_REVIEW_CAP_REACHED,
      json: {
        outcome: "refused",
        card,
        reason: r.kind,
        base_commit: r.baseCommit,
        head_tree: r.headTree,
        ...parts.keys,
      },
      text: parts.text,
    };
  }
  if (r.kind === "same-tree") {
    const parts = refusalParts(
      card,
      r.kind,
      `round ${r.round} failed on this same tree and nothing is new; a finding reply or a finding waiver newer than round ${r.round} can justify another call`,
    );
    return {
      code: EXIT_REVIEW_CAP_REACHED,
      json: { outcome: "refused", card, reason: r.kind, round: r.round, ...parts.keys },
      text: parts.text,
    };
  }
  if (r.kind === "extra-file-no-reason" || r.kind === "extra-file-protected") {
    return extraFileRefusalOutput(card, r);
  }
  const parts = refusalParts(card, r.kind, `${r.attempts} attempts ended without a verdict`);
  return {
    code: EXIT_REVIEW_NO_VERDICT_LIMIT,
    json: {
      outcome: "refused",
      card,
      reason: r.kind,
      attempts: r.attempts,
      limit: r.limit,
      ...parts.keys,
    },
    text: parts.text,
  };
}

export function outcomeOutput(
  card: string,
  outcome: ReviewOutcome,
  surviving: number | null,
): Output {
  switch (outcome.kind) {
    case "verdict": {
      const { verdict, findings: all } = outcome.verdict;
      const findings = all.filter((f) => f.disposition === "blocking");
      const held = all
        .filter((f) => f.disposition !== "blocking")
        .map((f) => ({ id: f.id, disposition: f.disposition }));
      const lines = findings.map(
        (f) => `  ${f.id} ${f.severity} ${f.file}:${f.line} ${f.problem}\n    fix: ${f.fix}`,
      );
      return {
        code: verdict === "PASS" ? EXIT_OK : EXIT_FAIL,
        json: {
          outcome: "verdict",
          card,
          budget: outcome.budget,
          round: outcome.round,
          cap: outcome.cap,
          base_commit: outcome.baseCommit,
          head_tree: outcome.headTree,
          verdict,
          findings,
          held,
        },
        text: [
          `${verdict} (${outcome.budget === "rebase" ? "rebase-review " : ""}round ${outcome.round} of ${outcome.cap})`,
          ...lines,
          ...(held.length === 0
            ? []
            : [`  held, not blocking: ${held.map((h) => `${h.id} ${h.disposition}`).join(", ")}`]),
        ].join("\n"),
      };
    }
    case "no-verdict":
      return {
        code: EXIT_REVIEW_NO_VERDICT,
        json: {
          outcome: "no-verdict",
          card,
          attempt: outcome.attempt,
          limit: outcome.limit,
          reason: outcome.reason,
        },
        text: `no verdict (attempt ${outcome.attempt} of ${outcome.limit}): ${outcome.reason}`,
      };
    case "rate-limited":
      return {
        code: EXIT_REVIEW_RATE_LIMITED,
        json: { outcome: "rate-limited", card, reason: outcome.reason },
        text: "rate limited: wait one minute and call again; no attempt or round was used",
      };
    case "refused":
      return refusedOutput(card, outcome.refusal, surviving);
    default:
      return assertNever(outcome);
  }
}

function openStore(
  config: Config,
  home: string,
  deps: CliDeps,
  hooks: StoreOpenHooks = {},
): Store | string {
  const store = Store.openIn(home, config, deps.clock, hooks);
  return store.ok ? store.value : describeStoreError(store.error);
}

/**
 * The one project whose listed teams hold the prefix of the card id; undefined when no
 * project or more than one project fits, so the caller's own default applies.
 */
export function projectOfCardPrefix(config: Config, card: string): string | undefined {
  const id = trackerIdOf(card);
  const prefix = id.slice(0, id.lastIndexOf("-"));
  const fit = Object.keys(config.projects ?? {}).filter((name) =>
    projectTeams(config, name).includes(prefix),
  );
  const [only] = fit;
  return fit.length === 1 && only !== undefined ? only : undefined;
}

/** The text of the card for the scope check; null when it cannot be read here. */
async function cardTextOf(
  config: Config,
  deps: CliDeps,
  store: Store,
  card: string,
  explicit?: string,
): Promise<string | null> {
  const selected = sessionProject(config, devdHome(deps.env), deps, explicit);
  if (selected.error !== undefined) return null;
  const project = selected.project ?? projectOfCardPrefix(config, card);
  // With several projects, a card id that does not name exactly one is not guessed.
  if (project === undefined && Object.keys(config.projects ?? {}).length > 1) return null;
  const open = openCardAccess(config, project, deps.env, deps.tracker);
  if (!open.ok) return null;
  const read = await readCardText(store, open.value, card, { clock: deps.clock, warn: () => {} });
  return read.ok ? read.value.description : null;
}

/** The scope mismatch of the card; "unreadable" when the card text cannot be read. */
async function scopeHold(
  config: Config,
  deps: CliDeps,
  store: Store,
  card: string,
  project?: string,
  current?: readonly string[] | null,
): Promise<string[] | "unreadable"> {
  try {
    return await scopeMismatch(
      store,
      card,
      () => cardTextOf(config, deps, store, card, project),
      current,
      (text) =>
        evidenceApproval(
          store,
          config,
          card,
          project ?? store.latestSpecEvidenceAttempt(card)?.project ?? null,
          text,
        ),
    );
  } catch (e) {
    if (e instanceof ScopeUnreadable) return "unreadable";
    throw e;
  }
}

/** The project of the card: the explicit one, the session's, or the one its id prefix names. */
function projectNameOf(
  config: Config,
  card: string,
  explicit: string | undefined,
  deps: CliDeps,
): string | undefined {
  const named = sessionProject(config, devdHome(deps.env), deps, explicit).project;
  if (named !== undefined) return named;
  const byPrefix = projectOfCardPrefix(config, card);
  if (byPrefix !== undefined) return byPrefix;
  const names = Object.keys(config.projects ?? {});
  return names.length === 1 ? names[0] : undefined;
}

/** The repos that may hold the card worktree: the project's configured repo, then the cwd. */
function repoCandidates(
  project: string | undefined,
  config: Config,
  deps: CliDeps,
  store: Store,
  card: string,
): string[] {
  const entry = project === undefined ? undefined : config.projects?.[project];
  const key = store.newestEngineerSession(card)?.repo_key;
  if (key !== undefined && entry?.repos !== undefined) {
    const selected = entry.repos[key];
    return selected === undefined ? [] : [selected.path, deps.cwd];
  }
  return [
    ...(entry?.repos === undefined
      ? entry === undefined
        ? []
        : [entry.repo]
      : Object.values(entry.repos).map((r) => r.path)),
    deps.cwd,
  ];
}

/**
 * HQ holds no worktree of the card: runs `devd review raise-cap` on the machine of the card's
 * Engineer session. That run reads the current diff there and updates the cap on HQ.
 * Returns its exit code, or a refusal code when no machine can read the diff.
 */
async function raiseOnWorker(
  config: Config,
  deps: CliDeps,
  store: Store,
  card: string,
  project: string | undefined,
  home: string,
  to: number | undefined,
  parts: readonly ChangePart[] | null = null,
): Promise<number> {
  const session = store.newestEngineerSession(card);
  const machine = session?.machine;
  if (machine === undefined || machine === HQ_MACHINE) {
    deps.err(
      `refused scope-unreadable: the branch of ${card} cannot be read here and no worker holds it, so the scope cannot be checked; the review cap was not changed\n`,
    );
    return EXIT_FAIL;
  }
  const logger = new JsonlFileLogger(config.log_path ?? join(home, "devd.log"), deps.clock);
  // The worker run proves itself to HQ with a key that HQ issues for this card: it has no session.
  const sent = keyedWorkerCall(issueHqKey(store, card), [
    "devd",
    "review",
    "raise-cap",
    card,
    ...(project === undefined ? [] : ["--project", project]),
    ...(to === undefined ? [] : ["--to", String(to)]),
    // The worker reads the branch paths from the session's own directory; for a card of
    // several repos, from every worktree HQ recorded on that machine.
    ...(parts === null
      ? session?.cwd
        ? ["--cwd", session.cwd]
        : []
      : parts.flatMap((part) => ["--part", `${part.key}=${part.repo}`])),
  ]);
  const res = await cliTransport({ logger, home, deps }).exec(machine, sent.argv, {
    timeoutMs: 120_000,
    stdin: sent.stdin,
  });
  if (!res.ok) {
    deps.err(
      `devd review raise-cap: ${machine} did not answer (${res.error.kind}); the review cap may have changed if the worker reached HQ: check the cap on HQ before you run raise-cap again\n`,
    );
    return EXIT_FAIL;
  }
  deps.out(res.value.stdout);
  deps.err(res.value.stderr);
  return res.value.exitCode ?? EXIT_FAIL;
}

/** The scope-mismatch refusal text: the paths, then the three steps in order. */
export const scopeRefusalText = (card: string, paths: readonly string[]): string =>
  `refused scope-mismatch: ${scopeMismatchLine(card, paths)} To go on: 1. edit the card text to add a Decided scope line that covers ${paths.join(", ")}; 2. pass \`devd review spec\`; 3. run \`devd review raise-cap\` again. The review cap was not changed.\n`;

function badTarget(store: Store, card: string, to: number | undefined): CapRaised | undefined {
  const bad = capTargetRefusal(store, card, to);
  return bad === undefined
    ? undefined
    : { budget: "fix", applied: 0, cap: bad.cap, refused: bad.why };
}

/** The raise on the machine that holds the cap: the scope check, then the raise. */
async function raiseHere(
  config: Config,
  deps: CliDeps,
  store: Store,
  card: string,
  project: string | undefined,
  current: readonly string[] | null,
  to: number | undefined,
  refuse: (why: string) => number,
  refuseScope: (paths: readonly string[]) => number,
): Promise<CapRaised | number> {
  const held = await scopeHold(config, deps, store, card, project, current);
  if (held === "unreadable")
    return refuse(`${card}: the card text cannot be read, so the scope cannot be checked`);
  if (held.length > 0) return refuseScope(held);
  // The cap may have changed during the scope check: check the target again before any write.
  const bad = badTarget(store, card, to);
  if (bad !== undefined) return bad;
  clearScopeHold(store, card);
  return raiseCapBy(store, card, to);
}

type RaiseAt = {
  readonly cwd?: string | undefined;
  readonly parts?: readonly ChangePart[] | undefined;
};

/**
 * The paths the card branch changes now. For a card of several repos every worktree is read:
 * the ones HQ recorded, or the ones HQ sent to this worker as `at.parts`.
 */
async function pathsNow(
  config: Config,
  deps: CliDeps,
  store: Store,
  req: {
    readonly card: string;
    readonly named: string | undefined;
    readonly onHq: boolean;
    readonly at: RaiseAt;
  },
): Promise<
  Result<{ members: readonly ChangePart[] | null; current: readonly string[] | null }, string>
> {
  const { card, named, at } = req;
  // HQ holds the membership, so it never takes the repos of a card from a flag.
  const parts = req.onHq ? cardParts(store, card) : ok(at.parts ?? null);
  if (!parts.ok) return parts;
  const members = parts.value;
  if (members !== null) {
    // Worktrees that HQ recorded on a worker are read there, never at the same path here.
    const machine = store.newestEngineerSession(card)?.machine ?? HQ_MACHINE;
    const away = req.onHq && machine !== HQ_MACHINE;
    return ok({
      members,
      current: away
        ? null
        : await currentPartsPaths(
            members,
            store.repoLandings(card).filter((l) => l.merged_at !== null),
            card,
            deps.clock,
          ),
    });
  }
  const found = await branchPathsOf(
    repoCandidates(named, config, deps, store, card),
    card,
    deps.clock,
    deps.readChange,
    at.cwd === undefined ? [] : [at.cwd],
    store.listWorktrees(),
  );
  // Conflicting rows of the card are refused with their paths; another machine cannot answer.
  if (found.final === true) return err(found.refused);
  return ok({ members, current: found.paths });
}

/**
 * On HQ, when the branch was not read here: asks the worker that holds the worktrees, or
 * refuses. A member worktree of a card of several repos that cannot be read is not skipped.
 * Undefined when HQ read the branch itself.
 */
async function raiseFromHq(
  config: Config,
  deps: CliDeps,
  store: Store,
  req: {
    readonly card: string;
    readonly named: string | undefined;
    readonly home: string;
    readonly to: number | undefined;
    readonly members: readonly ChangePart[] | null;
  },
  current: readonly string[] | null,
): Promise<number | undefined> {
  const { card, named, home, to, members } = req;
  if (current !== null) return undefined;
  // No fallback to the review history: HQ asks the machine that holds the worktree.
  if (members === null) return await raiseOnWorker(config, deps, store, card, named, home, to);
  const machine = store.newestEngineerSession(card)?.machine ?? HQ_MACHINE;
  if (machine !== HQ_MACHINE)
    return await raiseOnWorker(config, deps, store, card, named, home, to, members);
  deps.err(
    `refused scope-unreadable: a worktree of ${card} cannot be read on this machine, so the scope cannot be checked; the review cap was not changed\n`,
  );
  return EXIT_FAIL;
}

/** Raises the cap unless the scope check refuses; the exit code when it did not raise. */
async function raiseGuarded(
  config: Config,
  deps: CliDeps,
  store: Store,
  card: string,
  project: string | undefined,
  home: string,
  to: number | undefined,
  at: RaiseAt,
): Promise<CapRaised | number> {
  // A run that HQ started on this machine has an HQ key and no session.
  const call = hqCallOf(deps);
  const refuse = (why: string) => {
    deps.err(`refused scope-mismatch: ${why}; the review cap was not changed\n`);
    return EXIT_REVIEW_CAP_REACHED;
  };
  const refuseScope = (paths: readonly string[]) => {
    deps.err(scopeRefusalText(card, paths));
    return EXIT_REVIEW_CAP_REACHED;
  };
  // The scope check reads the branch as it is now, not the paths of past reviews.
  const named = projectNameOf(config, card, project, deps);
  const read = await pathsNow(config, deps, store, { card, named, onHq: call === null, at });
  if (!read.ok) return refuse(`${read.error}, so the scope cannot be checked`);
  const { members, current } = read.value;
  if (call === null) {
    const raised = await raiseFromHq(
      config,
      deps,
      store,
      { card, named, home, to, members },
      current,
    );
    if (raised !== undefined) return raised;
    return (
      badTarget(store, card, to) ??
      (await raiseHere(config, deps, store, card, project, current, to, refuse, refuseScope))
    );
  }
  // HQ holds the review events, so it makes the check; this side sends the card text.
  const text = await cardTextOf(config, deps, store, card, project);
  const res = await hqStore(call, deps.clock, HQ_OPS, "raiseCap", {
    card,
    ...(to === undefined ? {} : { to }),
    ...(text === null ? {} : { text }),
    ...(current === null ? {} : { paths: current }),
    ...(members === null
      ? {}
      : { parts: members.map((part) => ({ key: part.key, path: part.repo })) }),
  });
  if (!res.ok) {
    deps.err(`devd review raise-cap: ${res.error.message}\n`);
    return EXIT_USAGE;
  }
  const raised = CapRaisedReply.parse(res.value);
  if (raised.unread === true) {
    deps.err(
      `refused scope-unreadable: the branch of ${card} cannot be read on this machine, so the scope cannot be checked; the review cap was not changed\n`,
    );
    return EXIT_FAIL;
  }
  const scope = raised.scope ?? [];
  return scope.length > 0 ? refuseScope(scope) : raised;
}

async function raiseCapCommand(
  args: readonly string[],
  config: Config,
  home: string,
  deps: CliDeps,
): Promise<number> {
  if (config.hq !== undefined && hqCallOf(deps) === null) {
    deps.err(
      "devd review raise-cap: run it on HQ; HQ runs it on this worker when the worktree is here\n",
    );
    return EXIT_USAGE;
  }
  const parsed = parseCommand(
    args,
    {
      project: { type: "string" },
      to: { type: "string" },
      cwd: { type: "string" },
      part: { type: "string", multiple: true },
    },
    z.strictObject({
      project: z.string().min(1).optional(),
      to: z.string().optional(),
      cwd: z.string().min(1).optional(),
      // `<repo key>=<worktree>`, once per repo of a card of several repos; HQ sends it.
      part: z.array(z.string().regex(/^[^=/]+=\/.+$/)).optional(),
    }),
    z.tuple([CardRef]),
  );
  if (!parsed.ok) {
    deps.err(`devd review raise-cap: ${parsed.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const [card] = parsed.value.positionals;
  const toText = parsed.value.flags.to;
  if (toText !== undefined && !/^[0-9]+$/.test(toText)) {
    deps.err(`devd review raise-cap: --to must be a whole number, got "${toText}"\n${USAGE}`);
    return EXIT_USAGE;
  }
  const to = toText === undefined ? undefined : Number(toText);
  const store = openStore(config, home, deps);
  if (typeof store === "string") {
    deps.err(`devd review: ${store}\n`);
    return EXIT_USAGE;
  }
  try {
    const got = await raiseGuarded(
      config,
      deps,
      store,
      card,
      parsed.value.flags.project,
      home,
      to,
      {
        cwd: parsed.value.flags.cwd,
        parts: parsed.value.flags.part?.map((p) => ({
          key: p.slice(0, p.indexOf("=")),
          repo: p.slice(p.indexOf("=") + 1),
        })),
      },
    );
    if (typeof got === "number") return got;
    const raised = got;
    if (raised.refused !== undefined) {
      deps.err(`devd review raise-cap: ${raised.refused}; the review cap was not changed\n`);
      return EXIT_USAGE;
    }
    if (raised.landed !== undefined) {
      deps.err(
        `refused card-landed: ${card} landed as ${raised.landed}; the review cap was not changed\n`,
      );
      return EXIT_USAGE;
    }
    const rounds = raised.budget === "fix" ? "fix-round" : "rebase-review";
    if (raised.applied === 0) {
      deps.err(
        `refused review-cap-limit: the ${rounds} cap for ${card} is ${raised.cap} rounds, the hard limit; ${REPORT_BLOCKED}\n`,
      );
      return EXIT_REVIEW_CAP_REACHED;
    }
    deps.out(
      raised.budget === "fix"
        ? `raised the review cap for ${card} to ${raised.cap} fix rounds\n`
        : `raised the rebase-review cap for ${card} to ${raised.cap} rebase-review rounds\n`,
    );
    return EXIT_OK;
  } finally {
    store.close();
  }
}

async function resetAttemptsCommand(
  args: readonly string[],
  config: Config,
  home: string,
  deps: CliDeps,
): Promise<number> {
  const parsed = parseCommand(args, {}, z.strictObject({}), z.tuple([CardRef]));
  if (!parsed.ok) {
    deps.err(`devd review reset-attempts: ${parsed.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const [card] = parsed.value.positionals;
  const store = openStore(config, home, deps);
  if (typeof store === "string") {
    deps.err(`devd review: ${store}\n`);
    return EXIT_USAGE;
  }
  try {
    const call = hqCallOf(deps);
    if (call === null) {
      store.resetNoVerdictAttempts(card);
    } else {
      const res = await hqStore(call, deps.clock, HQ_OPS, "resetNoVerdictAttempts", { card });
      if (!res.ok) {
        deps.err(`devd review reset-attempts: ${res.error.message}\n`);
        return EXIT_USAGE;
      }
    }
    deps.out(`reset no-verdict attempts for ${card}\n`);
    return EXIT_OK;
  } finally {
    store.close();
  }
}

const WaiveFlags = z.strictObject({
  reason: z.string(),
  evidence: z.string().optional(),
  check: z.string().optional(),
});

/** The longest check at 30 s, and the longest output kept. */
const WAIVE_CHECK_TIMEOUT_MS = 30_000;
const WAIVE_CHECK_OUTPUT_MAX = 4000;

/** Runs the waiver's check with `sh -c`; an exit code of null is a timeout or an exec error. */
export async function runWaiveCheck(
  cmd: string,
  deps: Pick<CliDeps, "clock" | "cwd" | "exec">,
  logger: Logger,
  timeoutMs = WAIVE_CHECK_TIMEOUT_MS,
  outputMax = WAIVE_CHECK_OUTPUT_MAX,
) {
  const res = await Promise.resolve()
    .then(() =>
      (deps.exec ?? run)(
        {
          cmd: "/bin/sh",
          args: ["-c", cmd],
          cwd: deps.cwd,
          purpose: "review waive check",
          timeoutMs,
        },
        { clock: deps.clock, logger },
      ),
    )
    .catch(() => null);
  // An exec error, even a thrown one, is no exit code: the Store refuses it.
  if (res === null || !res.ok) return { check_output: "", check_exit: null };
  const { stdout, stderr, exitCode, signal, timedOut } = res.value;
  return {
    check_output: `${stdout}${stderr}`.slice(0, outputMax),
    check_exit: timedOut || signal !== null ? null : exitCode,
  };
}

/** What a waiver adds to its input: {} for the owner, null when a TL form lacks a flag. */
async function waiveProof(
  flags: z.infer<typeof WaiveFlags>,
  callerRole: string | null,
  deps: CliDeps,
  config: Config,
  home: string,
) {
  // The check runs only for a session whose role the Store may accept.
  if (callerRole === null || !mayActAs(callerRole, "tl")) return {};
  const { evidence, check } = flags;
  if (evidence === undefined || check === undefined) return null;
  const logger = new JsonlFileLogger(config.log_path ?? join(home, "devd.log"), deps.clock);
  return { evidence, check_cmd: check, ...(await runWaiveCheck(check, deps, logger)) };
}

async function waiveCommand(
  args: readonly string[],
  config: Config,
  home: string,
  deps: CliDeps,
): Promise<number> {
  const parsed = parseCommand(
    args,
    { reason: { type: "string" }, evidence: { type: "string" }, check: { type: "string" } },
    WaiveFlags,
    z.tuple([CardRef, z.string().min(1)]),
  );
  if (!parsed.ok) {
    deps.err(`devd review waive: ${parsed.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const [card, finding] = parsed.value.positionals;
  const store = openStore(config, home, deps, storeHooksOf(deps));
  if (typeof store === "string") {
    deps.err(`devd review: ${store}\n`);
    return EXIT_USAGE;
  }
  try {
    const role = deps.env.DEVD_ROLE;
    const session = deps.env.DEVD_SESSION_ID;
    // A call with no session is the owner, whatever DEVD_ROLE says.
    const callerRole =
      session === undefined || session === "" || role === undefined || role === "" ? null : role;
    const proof = await waiveProof(parsed.value.flags, callerRole, deps, config, home);
    if (proof === null) {
      deps.err(
        'devd review waive: a TL or EM waiver needs --evidence "<file:line quoted text>" and --check <cmd>\n',
      );
      return EXIT_USAGE;
    }
    const result = await reviewLedgerOf(deps, store).waiveFinding({
      card,
      finding,
      reason: parsed.value.flags.reason,
      caller_role: callerRole,
      session_id: session === undefined || session === "" ? null : session,
      ...proof,
    });
    if (result.kind === "refused") {
      deps.err(`refused review-waive: ${result.why}\n`);
      return EXIT_USAGE;
    }
    deps.out(`waived ${finding} on ${card}\n`);
    if (result.passed !== null) {
      const { base_commit: base, head_tree: tree } = result.passed;
      deps.out(`the review for base ${base.slice(0, 8)} and tree ${tree.slice(0, 8)} now passes\n`);
    }
    return EXIT_OK;
  } catch (cause) {
    if (cause instanceof HqLedgerError) {
      deps.err(`devd review waive: ${describeLedgerError(cause)}\n`);
      return EXIT_USAGE;
    }
    throw cause;
  } finally {
    store.close();
  }
}

const ReplyFlags = z.strictObject({
  project: z.string().min(1).optional(),
  card: CardRef,
  finding: z.string().min(1),
  fixed: z.string().optional(),
  "decided-by": z.string().optional(),
  disputed: z.string().optional(),
  repo: z.string().min(1).optional(),
});

type ReplyChoice = { readonly kind: FindingReplyKind; readonly value: string };

/** The one form the flags name, or null when they name none or more than one. */
function replyChoice(f: z.infer<typeof ReplyFlags>): ReplyChoice | null {
  const forms: ReplyChoice[] = [];
  if (f.fixed !== undefined) forms.push({ kind: "fixed", value: f.fixed });
  if (f["decided-by"] !== undefined) forms.push({ kind: "decided-by", value: f["decided-by"] });
  if (f.disputed !== undefined) forms.push({ kind: "disputed", value: f.disputed });
  return forms.length === 1 ? (forms[0] ?? null) : null;
}

/** Why a commit is not one a `fixed` reply may name, or null when it is. */
async function commitProblem(
  deps: CliDeps,
  logger: JsonlFileLogger,
  repo: string,
  commit: string,
): Promise<string | null> {
  if (!/^[0-9a-fA-F]{7,40}$/.test(commit)) return `${commit} is not 7 to 40 hex characters`;
  const env = Object.fromEntries(
    Object.entries(deps.env).filter((e): e is [string, string] => e[1] !== undefined),
  );
  const git = deps.git({ clock: deps.clock, logger, env });
  const run = async (args: string[]) => git({ cwd: repo, args, timeoutMs: 5_000 });
  const exists = await run(["cat-file", "-e", `${commit}^{commit}`]);
  if (!exists.ok) return `git failed: ${exists.error}`;
  if (exists.value.exitCode !== 0) return `${commit} is not a commit in ${repo}`;
  const ancestor = await run(["merge-base", "--is-ancestor", commit, "HEAD"]);
  if (!ancestor.ok) return `git failed: ${ancestor.error}`;
  if (ancestor.value.exitCode !== 0) return `${commit} is not an ancestor of HEAD`;
  return null;
}

type ReplyFields = { readonly ref: string | null; readonly reason: string | null };
type Checked = Result<ReplyFields, string>;

/** The Decided entry a `decided-by` reply names, when the card has it and its scope covers `file`. */
async function decidedRef(
  config: Config,
  deps: CliDeps,
  store: Store,
  req: {
    readonly card: string;
    readonly file: string;
    readonly id: string;
    readonly project?: string | undefined;
  },
): Promise<Checked> {
  const selected = sessionProject(config, devdHome(deps.env), deps, req.project);
  if (selected.error !== undefined) return err(selected.error);
  const open = openCardAccess(config, selected.project, deps.env, deps.tracker);
  if (!open.ok) return err(describeCardError(open.error));
  const read = await readCardText(store, open.value, req.card, {
    clock: deps.clock,
    warn: (line) => deps.err(`devd review reply: warning: ${line}\n`),
  });
  if (!read.ok) return err(describeCardError(read.error));
  const decided = parseDecided(read.value.description);
  if (!decided.ok) return err(`the card has a ${describeDecidedError(decided.error)}`);
  const entry = decided.value.find((d) => d.id === req.id);
  if (entry === undefined) return err(`the card has no Decided entry ${req.id}`);
  if (!scopeMatches(entry.scope, req.file)) {
    return err(`${entry.id} has scope ${entry.scope}, which does not cover ${req.file}`);
  }
  return ok({ ref: entry.id, reason: null });
}

/** The reason of a `disputed` reply: not blank, at most `REPLY_REASON_MAX` characters. */
function disputedReason(value: string): Checked {
  if (value.length > REPLY_REASON_MAX) {
    return err(`the reason is longer than ${REPLY_REASON_MAX} characters`);
  }
  const reason = value.trim();
  return reason === "" ? err("the reason is blank") : ok({ ref: null, reason });
}

/** Checks the value of the one reply form the flags gave. */
async function checkChoice(
  config: Config,
  deps: CliDeps,
  store: Store,
  logger: JsonlFileLogger,
  req: {
    readonly card: string;
    readonly file: string;
    readonly repo: string;
    readonly choice: ReplyChoice;
    readonly project?: string | undefined;
  },
): Promise<Checked> {
  const { choice } = req;
  if (choice.kind === "decided-by") {
    return decidedRef(config, deps, store, {
      card: req.card,
      file: req.file,
      id: choice.value,
      project: req.project,
    });
  }
  if (choice.kind === "disputed") return disputedReason(choice.value);
  const problem = await commitProblem(deps, logger, req.repo, choice.value);
  return problem === null ? ok({ ref: choice.value, reason: null }) : err(problem);
}

/**
 * `devd review reply`: records the Engineer's answer to one finding. The rows are read once;
 * the finding is checked against them and the write carries the row id of that read, so HQ
 * refuses it when a review ran since. `afterRead` is a test hook that runs between the two.
 */
/**
 * The worktree that holds the commits for `file` of a card of several repos: the file's
 * `<key>/` prefix names the repo. Undefined for a card of one repo.
 */
function replyRepo(
  store: Store,
  card: string,
  finding: string,
  file: string,
): Result<string | undefined, string> {
  const parts = cardParts(store, card);
  if (!parts.ok) return err(`${parts.error}, so the reply cannot be checked`);
  if (parts.value === null) return ok(undefined);
  const owner = parts.value.find((part) => file.startsWith(`${part.key}/`));
  return owner === undefined
    ? err(`${file} of finding ${finding} is in no repo of ${card}`)
    : ok(owner.repo);
}

export async function replyCommand(
  args: readonly string[],
  config: Config,
  home: string,
  deps: CliDeps,
  afterRead?: () => Promise<void>,
): Promise<number> {
  const parsed = parseFlags(
    args,
    {
      card: { type: "string" },
      finding: { type: "string" },
      project: { type: "string" },
      fixed: { type: "string" },
      "decided-by": { type: "string" },
      disputed: { type: "string" },
      repo: { type: "string" },
    },
    ReplyFlags,
  );
  if (!parsed.ok) {
    deps.err(`devd review reply: ${parsed.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const flags = parsed.value;
  const choice = replyChoice(flags);
  if (choice === null) {
    deps.err(`devd review reply: give exactly one of --fixed, --decided-by, --disputed\n${USAGE}`);
    return EXIT_USAGE;
  }
  if (deps.env[CODEX_ENGINEER_VARIABLE] === "1")
    return publishCodexReviewReply(deps, flags, choice);
  return recordReviewReply(config, home, deps, flags, choice, afterRead);
}

function publishCodexReviewReply(
  deps: CliDeps,
  flags: z.infer<typeof ReplyFlags>,
  choice: NonNullable<ReturnType<typeof replyChoice>>,
): number | Promise<number> {
  const { card, finding } = flags;
  const refuse = (why: string): number => {
    deps.err(`refused review-reply: ${why}\n`);
    return EXIT_USAGE;
  };
  if (flags.project !== undefined || flags.repo !== undefined)
    return refuse("the worker uses the project and checkout of its assignment");
  return publishBeforeCodexGate(deps, card, {
    review: { kind: "reply", finding, choice: choice.kind, value: choice.value },
  });
}

async function recordReviewReply(
  config: Config,
  home: string,
  deps: CliDeps,
  flags: z.infer<typeof ReplyFlags>,
  choice: NonNullable<ReturnType<typeof replyChoice>>,
  afterRead?: () => Promise<void>,
): Promise<number> {
  const { card, finding } = flags;
  const refuse = (why: string): number => {
    deps.err(`refused review-reply: ${why}\n`);
    return EXIT_USAGE;
  };
  const store = openStore(config, home, deps, storeHooksOf(deps));
  if (typeof store === "string") {
    deps.err(`devd review: ${store}\n`);
    return EXIT_USAGE;
  }
  const logger = new JsonlFileLogger(config.log_path ?? join(home, "devd.log"), deps.clock);
  try {
    const ledger = reviewLedgerOf(deps, store);
    const rows = (await ledger.reviewVerdictsForCard(card)).filter(
      (r) => r.carried_from_tree === null,
    );
    const { latest, files } = replyTargets(rows);
    const missing = noReplyTarget(card, finding, files);
    if (missing !== null) return refuse(missing);
    const file = files.get(finding) ?? "";
    const owner = replyRepo(store, card, finding, file);
    if (!owner.ok) return refuse(owner.error);
    const checked = await checkChoice(config, deps, store, logger, {
      card,
      file,
      repo: owner.value ?? flags.repo ?? deps.cwd,
      project: flags.project,
      choice,
    });
    if (!checked.ok) return refuse(checked.error);
    if (afterRead !== undefined) await afterRead();
    const result = await ledger.recordFindingReply({
      card,
      finding,
      kind: choice.kind,
      ...checked.value,
      expected_row: latest,
    });
    if (result.kind === "refused") return refuse(result.why);
    deps.out(`replied ${choice.kind} to ${finding} on ${card}\n`);
    return EXIT_OK;
  } catch (cause) {
    if (cause instanceof HqLedgerError) {
      deps.err(`devd review reply: ${describeLedgerError(cause)}\n`);
      return EXIT_USAGE;
    }
    throw cause;
  } finally {
    store.close();
  }
}

/** The card's report from the ledger's rows; an unreadable card text counts as no Decided entries. */
async function buildReport(
  deps: CliDeps,
  store: Store,
  req: { readonly card: string; readonly access: CardAccess },
): Promise<CapReport> {
  const ledger = reviewLedgerOf(deps, store);
  const read = await readCardText(store, req.access, req.card);
  const parsed = read.ok ? parseDecided(read.value.description) : null;
  const decided = parsed?.ok ? parsed.value : [];
  return capReport(
    req.card,
    await ledger.reviewVerdictsForCard(req.card),
    await ledger.findingRepliesForCard(req.card),
    await ledger.findingWaiversForCard(req.card),
    decided,
    await ledger.reviewBudget(req.card),
    await ledger.carriedVerdictsForCard(req.card),
  );
}

const ReportFlagsSchema = z.strictObject({
  card: CardRef,
  project: z.string().min(1).optional(),
  json: z.boolean().optional(),
});

/** `devd review report`: prints the card's surviving blocking findings. Writes nothing. */
async function reportCommand(
  args: readonly string[],
  config: Config,
  home: string,
  deps: CliDeps,
): Promise<number> {
  const parsed = parseFlags(
    args,
    { card: { type: "string" }, project: { type: "string" }, json: { type: "boolean" } },
    ReportFlagsSchema,
  );
  if (!parsed.ok) {
    deps.err(`devd review report: ${parsed.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const { card, project, json } = parsed.value;
  const selected = sessionProject(config, home, deps, project);
  if (selected.error !== undefined) {
    deps.err(`devd review: ${selected.error}\n`);
    return EXIT_USAGE;
  }
  const open = openCardAccess(config, selected.project, deps.env, deps.tracker);
  if (!open.ok) {
    deps.err(`devd review report: ${describeCardError(open.error)}\n`);
    return EXIT_USAGE;
  }
  const store = openStore(config, home, deps, storeHooksOf(deps));
  if (typeof store === "string") {
    deps.err(`devd review: ${store}\n`);
    return EXIT_USAGE;
  }
  try {
    const report = await buildReport(deps, store, { card, access: open.value });
    deps.out(json === true ? `${JSON.stringify(report)}\n` : `${reportText(report)}\n`);
    return EXIT_OK;
  } catch (cause) {
    if (cause instanceof HqLedgerError) {
      deps.err(`devd review report: ${describeLedgerError(cause)}\n`);
      return EXIT_USAGE;
    }
    throw cause;
  } finally {
    store.close();
  }
}

/** The surviving blocking findings when the call was refused at the cap; null when it was not or the count failed. */
async function survivingAtCap(
  deps: CliDeps,
  store: Store,
  req: { readonly card: string; readonly access: CardAccess },
  outcome: ReviewOutcome,
): Promise<number | null> {
  if (outcome.kind !== "refused") return null;
  const kind = outcome.refusal.kind;
  if (kind !== "cap-reached" && kind !== "rebase-cap-reached") return null;
  try {
    return (await buildReport(deps, store, req)).surviving.length;
  } catch (cause) {
    // The refusal stands without the count; the pointer to the report is always printed.
    const why = cause instanceof HqLedgerError ? describeLedgerError(cause) : String(cause);
    noticeOf(deps)(`devd review: warning: could not count the surviving findings: ${why}\n`);
    return null;
  }
}

/**
 * Settles each pending TL waiver of the card: kept only when its stored check exits 0 and its
 * output lacks the quoted evidence. Runs on HQ, where the waivers are stored.
 */
async function settleWaivers(
  card: string,
  ledger: ReviewLedger,
  deps: CliDeps,
  logger: Logger,
): Promise<string | null> {
  try {
    return await settleEach(card, ledger, deps, logger);
  } catch (cause) {
    if (cause instanceof HqLedgerError) return describeLedgerError(cause);
    throw cause;
  }
}

async function settleEach(
  card: string,
  ledger: ReviewLedger,
  deps: CliDeps,
  logger: Logger,
): Promise<null> {
  for (const w of await ledger.pendingWaiversForCard(card)) {
    const quoted = w.evidence == null ? null : evidenceQuote(w.evidence);
    const check = w.check_cmd == null || quoted === null ? null : w.check_cmd;
    const done =
      check === null
        ? null
        : await runWaiveCheck(
            check,
            deps,
            logger,
            WAIVE_CHECK_TIMEOUT_MS,
            Number.POSITIVE_INFINITY,
          );
    const kept =
      done !== null && done.check_exit === 0 && !done.check_output.includes(quoted ?? "");
    await ledger.recheckWaiver(card, w.finding_id, kept);
  }
  return null;
}

/** The card's first review moves it to in_review; a later one leaves it where it is. */
async function moveOnFirstReview(ctx: {
  card: string;
  access: CardAccess;
  store: Store;
  deps: CliDeps;
  logger: Logger;
  refreshWarned: boolean;
}): Promise<void> {
  const { card, access, store, deps, logger } = ctx;
  const reviewed = store
    .cardEvents(card)
    .some(
      (e) =>
        e.kind === "card.moved" &&
        e.data.state === "in_review" &&
        (e.data.connection ?? access.name) === access.name,
    );
  if (reviewed) return;
  const cache = { store, clock: deps.clock, logger };
  const warning = await moveStageVia(cache, access, card, "in_review", "review");
  // A worker keeps the stage in its own store; its next stage pass sends it to HQ, so a review that
  // finished never fails on an HQ that has since turned newer.
  // One warning line per call; the refresh line stands alone.
  if (warning !== null && !ctx.refreshWarned) noticeOf(deps)(`devd review: warning: ${warning}\n`);
}

/** The base and tree a refused review has no PASS verify for, with the repo when it has one. */
function verifyKeyText(r: {
  readonly baseCommit: string;
  readonly headTree: string;
  readonly repoKey?: string;
}): string {
  const repo = r.repoKey === undefined ? "" : `repo ${r.repoKey}, `;
  return `${repo}base ${r.baseCommit.slice(0, 8)} and tree ${r.headTree.slice(0, 8)}`;
}

/**
 * The review request: for a card of several repositories, the card's key from `cardKeyOf`,
 * the one that full verify and ship ask for, with its first worktree as `repo`.
 */
export async function reviewRequest(
  store: Store,
  card: string,
  at: {
    readonly repo: string | undefined;
    readonly cwd: string;
    readonly base: string | undefined;
  },
  deps: RunDeps,
): Promise<Result<ReviewRequest, string>> {
  const key = await cardKeyOf(store, card, deps);
  if (!key.ok) return key;
  const repo = at.repo ?? key.value?.parts[0]?.repo ?? at.cwd;
  const request = { card, repo, baseBranch: at.base };
  return ok(key.value === null ? request : { ...request, key: key.value });
}

/**
 * The store of a review, or why the review cannot start. `--base` does not apply to a card of
 * several repos: its key is against each repo's default branch, as full verify and ship read
 * it, so a review against another branch could never be asked for.
 */
function reviewStore(
  config: Config,
  home: string,
  deps: CliDeps,
  card: string,
  base: string | undefined,
): Store | string {
  const store = openStore(config, home, deps, storeHooksOf(deps));
  if (typeof store === "string" || base === undefined || store.cardRepos(card).length < 2)
    return store;
  store.close();
  return `--base does not apply to ${card}, a card of several repos`;
}

async function review(
  args: readonly string[],
  config: Config,
  home: string,
  deps: CliDeps,
): Promise<number> {
  const flags = parseFlags(
    args,
    {
      card: { type: "string" },
      project: { type: "string" },
      base: { type: "string" },
      repo: { type: "string" },
      json: { type: "boolean" },
    },
    ReviewFlags,
  );
  if (!flags.ok) {
    deps.err(`devd review: ${flags.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  if (deps.env[CODEX_ENGINEER_VARIABLE] === "1") return publishCodexReview(deps, flags.value);
  return reviewCheckout(config, home, deps, flags.value);
}

function publishCodexReview(
  deps: CliDeps,
  flags: z.infer<typeof ReviewFlags>,
): Promise<number> | number {
  const { card, project, base, repo, json } = flags;
  if (project !== undefined || base !== undefined || repo !== undefined) {
    deps.err("devd review: the worker uses the project, base and checkout of its assignment\n");
    return EXIT_USAGE;
  }
  return publishBeforeCodexGate(deps, card, { review: { kind: "code", json: json === true } });
}

/**
 * The card reader of a review, behind the phase boundary. `runReview` calls it after its
 * verify and same-tree refusals and before the reviewer starts; when the boundary holds the
 * review, the request for the notes is left in `hold.text` and the review ends there.
 */
function holdingRead(
  hold: { text: string | null },
  at: {
    readonly store: Store;
    readonly config: Config;
    readonly deps: CliDeps;
    readonly card: string;
  },
  read: ReviewDeps["readCard"],
): ReviewDeps["readCard"] {
  return async () => {
    const card = await read();
    // A call that cannot read a well-formed card is refused by the review; it is no boundary.
    if (!card.ok || cardTextRefusal(card.value.description) !== null) return card;
    hold.text = holdAtBoundary(at.store, at.config, at.deps.env, at.card);
    return hold.text === null ? card : err("the phase handoff is asked for first");
  };
}

/** Prints why a review did not run and returns the exit code: the retry code when the boundary held it. */
function failedReview(
  deps: CliDeps,
  error: Parameters<typeof describeReviewError>[0],
  held: string | null,
): number {
  if (held !== null) {
    deps.out(held);
    return EXIT_RETRY;
  }
  deps.err(`devd review: ${describeReviewError(error)}\n`);
  return error.kind === "change" ? EXIT_USAGE : EXIT_FAIL;
}

/** The worktrees of the card that a rehearsal pushes: each repo of a card of several repos, else the one checkout. */
function rehearsalTrees(
  store: Store,
  card: string,
  at: { readonly repo: string },
): Result<{ readonly key: string | null; readonly path: string }[], string> {
  const parts = cardParts(store, card);
  if (!parts.ok) return parts;
  return ok(
    parts.value === null
      ? [{ key: null, path: at.repo }]
      : parts.value.map((p) => ({ key: p.key, path: p.repo })),
  );
}

type Git = ReturnType<CliDeps["git"]>;

/** The object id of each of `paths` that the head of `path` tracks. */
async function trackedIds(
  git: Git,
  path: string,
  paths: readonly string[],
): Promise<Record<string, string>> {
  const ids: Record<string, string> = {};
  if (paths.length === 0) return ids;
  const listed = await git({
    cwd: path,
    args: ["ls-tree", "-r", "HEAD", "--", ...paths],
    timeoutMs: 30_000,
  });
  if (!listed.ok || listed.value.exitCode !== 0) return ids;
  for (const line of listed.value.stdout.split("\n")) {
    const m = /^\d+ blob ([0-9a-f]+)\t(.+)$/.exec(line);
    if (m?.[1] !== undefined && m[2] !== undefined) ids[m[2]] = m[1];
  }
  return ids;
}

/** The head commit of a clean worktree, or why the worktree cannot be rehearsed. */
async function cleanHead(git: Git, path: string): Promise<Result<string, string>> {
  const g = async (args: string[]) => git({ cwd: path, args, timeoutMs: 30_000 });
  const status = await g(["status", "--porcelain"]);
  if (!status.ok || status.value.exitCode !== 0) return err(`git status failed in ${path}`);
  if (status.value.stdout.trim() !== "")
    return err(
      `the worktree ${path} has uncommitted changes: commit them first, so the rehearsal runs the committed change`,
    );
  const head = await g(["rev-parse", "HEAD"]);
  return head.ok && head.value.exitCode === 0
    ? ok(head.value.stdout.trim())
    : err(`git rev-parse HEAD failed in ${path}`);
}

/** What the worktrees hold now: the head commit of each repo, and the object id of each path the live checks name. */
async function rehearsalFacts(
  deps: CliDeps,
  logger: JsonlFileLogger,
  card: string,
  trees: readonly { readonly key: string | null; readonly path: string }[],
  paths: readonly string[],
): Promise<Result<{ commits: RehearsalCommit[]; ids: Record<string, string> }, string>> {
  const env = Object.fromEntries(
    Object.entries(deps.env).filter((e): e is [string, string] => e[1] !== undefined),
  );
  const git = deps.git({ clock: deps.clock, logger, env });
  const commits: RehearsalCommit[] = [];
  const ids: Record<string, string> = {};
  for (const { key, path } of trees) {
    const head = await cleanHead(git, path);
    if (!head.ok) return head;
    commits.push({ repo: key, commit: head.value });
    for (const [file, id] of Object.entries(await trackedIds(git, path, paths)))
      ids[scopedPath(key, file)] = id;
    const pushed = await git({
      cwd: path,
      args: ["push", "--force", "origin", `${head.value}:${rehearsalRef(card)}`],
      timeoutMs: 30_000,
    });
    if (!pushed.ok || pushed.value.exitCode !== 0)
      return err(
        `cannot push the head of ${path} to ${rehearsalRef(card)} on origin for the rehearsal`,
      );
  }
  return ok({ commits, ids });
}

/**
 * The rehearsal of the live checks, before any review work. Returns the exit code that refuses the
 * review, or null when the review may start: the card has no live check, or each one has a current
 * `CAN_RUN`. A refusal uses no review round. A call with no session (the owner) is not gated.
 */
async function rehearsalHold(
  deps: CliDeps,
  logger: JsonlFileLogger,
  store: Store,
  at: {
    readonly card: string;
    readonly access: CardAccess;
    readonly repo: string;
  },
): Promise<number | null> {
  const session = deps.env.DEVD_SESSION_ID;
  if (session === undefined || session === "") return null;
  const read = await readCardText(store, at.access, at.card);
  if (!read.ok) return null;
  const criteria = readCriteria(read.value.description);
  if (!criteria.ok) return null;
  const live = liveChecks(criteria.value);
  if (live.length === 0) return null;
  const trees = rehearsalTrees(store, at.card, at);
  if (!trees.ok) {
    deps.err(`devd review: ${trees.error}\n`);
    return EXIT_FAIL;
  }
  const paths = live.flatMap((c) => runPaths(c.run));
  const facts = await rehearsalFacts(deps, logger, at.card, trees.value, paths);
  if (!facts.ok) {
    deps.err(`devd review: ${facts.error}\n`);
    return EXIT_FAIL;
  }
  const checks = live.flatMap((c) => {
    const stamp = stampOf(criteria.value, c.n, facts.value.ids);
    return stamp === null ? [] : [stamp];
  });
  const input = {
    card: at.card,
    session,
    checks,
    commits: facts.value.commits,
    frame: frameOf(criteria.value),
  };
  const call = hqCallOf(deps);
  let gate: Gate;
  if (call === null) gate = gateRehearsal(store, input);
  else {
    const res = await hqStore(call, deps.clock, HQ_OPS, "rehearsalGate", input);
    if (!res.ok) {
      deps.err(`devd review: the rehearsal gate failed on HQ: ${res.error.message}\n`);
      return EXIT_FAIL;
    }
    gate = Gate.parse(res.value);
  }
  if (gate.state === "none" || gate.state === "ready") return null;
  deps.out(`${gateText(at.card, gate)}\n`);
  return EXIT_RETRY;
}

/** The corrections of live checks and the rehearsal results that the review reads, from the store that holds them. */
async function rehearsalNotesOf(deps: CliDeps, store: Store, card: string): Promise<string> {
  const call = hqCallOf(deps);
  if (call === null) return reviewNotes(store, card);
  const res = await hqStore(call, deps.clock, HQ_OPS, "rehearsalNotes", { card });
  return res.ok && typeof res.value === "string" ? res.value : "";
}

async function reviewCheckout(
  config: Config,
  home: string,
  deps: CliDeps,
  flags: z.infer<typeof ReviewFlags>,
): Promise<number> {
  const { card, project, base, repo, json } = flags;
  const selected = sessionProject(config, home, deps, project);
  if (selected.error !== undefined) {
    deps.err(`devd review: ${selected.error}\n`);
    return EXIT_USAGE;
  }
  const open = openCardAccess(config, selected.project, deps.env, deps.tracker);
  if (!open.ok) {
    deps.err(`devd review: ${describeCardError(open.error)}\n`);
    return EXIT_USAGE;
  }
  // Read before any review work: a failed read spends no review attempt.
  const settings = await reviewSettingsOf(
    deps,
    config,
    "code",
    selected.project ?? projectOfCardPrefix(config, card),
    card,
  );
  if (!settings.ok) {
    deps.err(`cannot read review settings: ${settings.error}\n`);
    return EXIT_FAIL;
  }
  // On a worker the budget and the verdicts are HQ's; this connection may not write them.
  const store = reviewStore(config, home, deps, card, base);
  if (typeof store === "string") {
    deps.err(`devd review: ${store}\n`);
    return EXIT_USAGE;
  }
  const logger = new JsonlFileLogger(config.log_path ?? join(home, "devd.log"), deps.clock);
  try {
    const request = await reviewRequest(
      store,
      card,
      { repo, cwd: deps.cwd, base },
      { clock: deps.clock, logger },
    );
    const unsettled = request.ok
      ? await settleWaivers(card, reviewLedgerOf(deps, store), deps, logger)
      : request.error;
    if (unsettled !== null || !request.ok) {
      deps.err(`devd review: ${unsettled}\n`);
      return EXIT_FAIL;
    }
    const rehearsal = await rehearsalHold(deps, logger, store, {
      card,
      access: open.value,
      repo: request.value.repo,
    });
    if (rehearsal !== null) return rehearsal;
    let refreshWarned = false;
    const hold: { text: string | null } = { text: null };
    const notes = await rehearsalNotesOf(deps, store, card);
    const res = await runReview(request.value, {
      store,
      rehearsalNotes: notes,
      ledger: reviewLedgerOf(deps, store),
      events: eventsOf(deps, store),
      clock: deps.clock,
      logger,
      reviewer: fallbackReviewer("code", reviewSlotsOf(settings.value), deps.reviewer, {
        clock: deps.clock,
        logger,
        version: deps.toolVersion,
        notice: fallbackNoticeOf(hqCallOf(deps), deps.clock, store),
      }),
      arbiter: arbiterFor(deps.reviewer, settings.value.tool, { clock: deps.clock, logger }),
      verifyResults: deps.verifyResults(store),
      lockDir: join(home, "locks"),
      ...(deps.readChange === undefined ? {} : { readChange: deps.readChange }),
      readCard: holdingRead(hold, { store, config, deps, card }, async () => {
        const read = await readCardText(store, open.value, card, {
          clock: deps.clock,
          warn: (line) => {
            refreshWarned = true;
            noticeOf(deps)(`devd review: warning: ${line}\n`);
          },
        });
        if (!read.ok) return err(describeCardError(read.error));
        const { title, description } = read.value;
        return ok({ id: card, title, description });
      }),
    });
    if (!res.ok) return failedReview(deps, res.error, hold.text);
    await moveOnFirstReview({ card, access: open.value, store, deps, logger, refreshWarned });
    const surviving = await survivingAtCap(deps, store, { card, access: open.value }, res.value);
    const output = outcomeOutput(card, res.value, surviving);
    deps.out(json === true ? `${JSON.stringify(output.json)}\n` : `${output.text}\n`);
    reportFailure(deps, failureReason(res.value, output));
    return output.code;
  } finally {
    store.close();
  }
}

/** True when `output` is a valid spec review: a PASS line with exit 0, or a FAIL line with exit 1 and findings. */
function validSpecOutput(stdout: string, code: number): boolean {
  const nl = stdout.indexOf("\n");
  const first = nl === -1 ? stdout : stdout.slice(0, nl);
  if (first === "VERDICT: PASS") return code === 0;
  if (first === "VERDICT: FAIL") {
    return (
      code === 1 &&
      nl !== -1 &&
      stdout
        .slice(nl + 1)
        .split("\n")
        .some((l) => l.trim() !== "")
    );
  }
  return false;
}

/**
 * `devd review spec <file>` with `DEVD_REVIEW_SPEC_CMD` set: runs that one executable with the
 * file path as its only argument, and prints its stdout only when the output is a valid review.
 */
/** The longest an override command may run, in ms. */
const SPEC_CMD_TIMEOUT_MS = 60_000;

async function overrideSpecCommand(
  cmd: string,
  args: readonly string[],
  config: Config,
  home: string,
  deps: CliDeps,
): Promise<number> {
  // `--card` is accepted so a caller can use the same arguments as the real command; the
  // override command gets the file path only.
  const parsed = parseCommand(
    args,
    { card: { type: "string" }, project: { type: "string" } },
    z.strictObject({ card: z.string().min(1).optional(), project: z.string().min(1).optional() }),
    z.tuple([z.string().min(1)]),
  );
  if (!parsed.ok) {
    deps.err(`devd review spec: ${parsed.error}\nusage: devd review spec <file> [--card <id>]\n`);
    return EXIT_USAGE;
  }
  const [file] = parsed.value.positionals;
  // The same criteria check as the normal reviewer, so the override cannot pass a card spawn refuses.
  let text: string | null = null;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    // The override command reports an unreadable file itself.
  }
  const noCriteria =
    text === null ? null : noCriteriaRefusal(parsed.value.flags.card ?? "(no card named)", text);
  if (noCriteria !== null) {
    deps.err(noCriteria);
    return EXIT_USAGE;
  }
  const logger = new JsonlFileLogger(config.log_path ?? join(home, "devd.log"), deps.clock);
  const res = await run(
    { cmd, args: [file], purpose: "review spec override", timeoutMs: SPEC_CMD_TIMEOUT_MS },
    { clock: deps.clock, logger },
  );
  const stdout = res.ok ? res.value.stdout : "";
  const ended = res.ok && res.value.signal === null && !res.value.timedOut;
  const code = ended ? res.value.exitCode : null;
  if (code === null || !validSpecOutput(stdout, code)) {
    deps.err(`devd review spec: invalid review output\n${stdout}`);
    return EXIT_REVIEW_NO_VERDICT;
  }
  deps.out(stdout);
  return code;
}

/**
 * `devd review --card <id>`: a fresh, read-only review of the committed change against
 * the card's goal, capped per card. `devd review raise-cap <id>` allows one more round.
 */
export async function reviewCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  if (args.length === 0) {
    deps.err(USAGE);
    return EXIT_USAGE;
  }
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  if (args[0] === "raise-cap")
    return await raiseCapCommand(args.slice(1), config.value, home, deps);
  if (args[0] === "reset-attempts")
    return await resetAttemptsCommand(args.slice(1), config.value, home, deps);
  if (args[0] === "waive") return waiveCommand(args.slice(1), config.value, home, deps);
  if (args[0] === "reply") return replyCommand(args.slice(1), config.value, home, deps);
  if (args[0] === "report") return reportCommand(args.slice(1), config.value, home, deps);
  if (args[0] === "spec-decide") return specDecideCommand(args.slice(1), config.value, home, deps);
  if (args[0] === "spec") {
    const override = deps.env.DEVD_REVIEW_SPEC_CMD;
    const chosen =
      override === undefined || override === ""
        ? undefined
        : () => overrideSpecCommand(override, args.slice(1), config.value, home, deps);
    if (
      chosen !== undefined &&
      config.value.hq === undefined &&
      !hasSpecEvidence(config.value) &&
      hqCallOf(deps) === null
    )
      return await chosen();
    return reviewSpecCommand(args.slice(1), config.value, home, deps, chosen);
  }
  return review(args, config.value, home, deps);
}
