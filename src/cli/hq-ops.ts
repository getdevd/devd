import { join } from "node:path";
import type { ZodType } from "zod";
import { z } from "zod";
import { CardStage } from "../core/card-stage.ts";
import type { Clock } from "../core/clock.ts";
import {
  type Config,
  describeConfigError,
  devdHome,
  loadConfig,
  ReviewKind,
  ReviewTool,
  readOwnerPromptPolicy,
  reviewersOf,
} from "../core/config.ts";
import { CardId, CardRef } from "../core/ids.ts";
import {
  anyLeadPolicy,
  knownReviewLane,
  leadReviewers,
  reviewLeadLane,
} from "../core/lead-policy.ts";
import { answerFromOwnerText } from "../core/owner-answer.ts";
import { repairCardOf } from "../core/repair-records.ts";
import { repositoryPath } from "../core/repositories.ts";
import { isEmRole } from "../core/role-rank.ts";
import {
  evidenceApproval,
  projectEvidence,
  requiresCardEvidenceMembership,
} from "../core/spec-evidence.ts";
import {
  BaseRedRow,
  CardClass,
  CardRow,
  capOf,
  describeStoreError,
  EventData,
  EventKind,
  ExitReason,
  FindingReplyRow,
  FindingWaiverRow,
  FollowupRow,
  type LandingSource,
  NeedRow,
  NewReviewVerdict,
  PmvVerdictInput,
  PmvVerdictRow,
  ProofInput,
  ProofRow,
  RecordFindingReplyInput,
  RepoLandingInput,
  RepoLandingRow,
  ReviewBudget,
  ReviewVerdictRow,
  SessionUsage,
  Store,
  VerificationRow,
  WaiveFindingInput,
} from "../core/store.ts";
import { LandingStateShape, landingState } from "../flow/acceptance.ts";
import { sendFallbackTell } from "../gates/review/fallback-notice.ts";
import { capTargetRefusal, raiseCapBy } from "../gates/review/gate.ts";
import { type Caller, HQ_KEY_EVENT, unackedTlTells } from "../messages/address.ts";
import { Gate, GateInput, gateRehearsal, reviewNotes } from "../pmv/rehearsal.ts";
import {
  ChecksReadInput,
  ChecksWindow,
  ChecksWindowInput,
  MergedInput,
  recordChecksRead,
  recordChecksWindow,
  recordMerged,
} from "../ship/checks-records.ts";
import { noteFlakyIn, noteTimeoutIn, openIncident } from "../tick/base-red.ts";
import { clearScopeHold, heldScope, scopeOf } from "../tick/scope.ts";
import { parseFlags } from "./args.ts";

/** Who runs an op on HQ: the caller of the session, and the session id the call carried. */
type HqCaller = Caller & { readonly sessionId: string | null };

/** Optional capability query on the existing worker health check. */
export const RESUME_POLICY_PROBE = "DEVD_RESUME_POLICY_TARGET";
export const WorkerResumePolicy = z.enum(["confirmed", "local", "refused"]);
export const HqPing = z.strictObject({
  session_id: z.string().nullable(),
  worker_resume_policy: WorkerResumePolicy.optional(),
});

/**
 * One op `devd hq-store` runs on HQ's store. The verb and the client read the same
 * descriptor, so the retry flag and the schemas are never kept twice.
 */
export type HqOp = {
  /** True when running the op twice has the same effect as once: the client may retry it. */
  readonly idempotent: boolean;
  readonly input: ZodType;
  readonly output: ZodType;
  /** `config` is HQ's own loaded config; most ops do not read it. */
  readonly run: (
    store: Store,
    input: unknown,
    caller: HqCaller,
    config: Config,
    context?: { readonly legacyReviewLane?: string | undefined },
  ) => unknown;
};

export type HqOps = Readonly<Record<string, HqOp>>;

/** The `seq` of the landing a pmv run began at. An older worker sends none. */
const LandingSeq = z.number().int().positive().optional();

const Superseded = z.strictObject({ superseded: z.literal(true) });

const EventInput = z.strictObject({ kind: EventKind, data: EventData });
const ExitInput = z.strictObject({ session_id: z.string().min(1), reason: ExitReason });
const CardInput = z.strictObject({ card_id: CardId });
const MergeInput = z.strictObject({
  card_id: CardId,
  repo: z.string().min(1),
  merge_time: z.number().int().nonnegative(),
  card_class: CardClass,
});
const LandingInput = z.strictObject({ card_id: CardId, commit: z.string().min(1) });
const AdoptInput = MergeInput.extend({
  commit: z.string().min(1),
  connection: z.string().min(1),
  project: z.string().min(1),
});
const FinishInput = MergeInput.extend({
  commit: z.string().min(1),
  connection: z.string().min(1),
});
const VerdictKey = z.strictObject({ card: z.string().min(1), commit: z.string().min(1) });
const VerdictInput = z.strictObject({
  row: PmvVerdictInput,
  usage: SessionUsage,
  landing: LandingSeq,
  verifier: z.string().min(1),
});

const text = z.string().min(1);
const AddFollowupInput = z.strictObject({
  connection: text,
  card: text,
  text,
  request_id: text,
});
const FallbackTellInput = z.strictObject({
  review: text,
  stopped: text,
  until: text.nullable(),
  answered: text,
  at: z.number().int().nonnegative(),
});
const AddNeedInput = z.strictObject({ repo: text, name: text, install: text, check: text });
const AddMachineNeedInput = z.strictObject({
  name: text,
  install: text,
  check: text,
  machines: text,
  sudo: z.boolean(),
});
const NeedsOfInput = z.strictObject({ repo: text });
const SetNeedStatusInput = z.strictObject({
  repo: text,
  name: text,
  status: NeedRow.shape.status,
});
const ListFollowupsInput = z.strictObject({
  connection: text,
  card: text.optional(),
  openOnly: z.boolean().optional(),
});
const DropFollowupInput = z.strictObject({
  connection: text,
  id: z.number().int().positive(),
  reason: text,
});
export const DropFollowupOutput = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("dropped") }),
  z.strictObject({ kind: z.literal("not-found") }),
  z.strictObject({ kind: z.literal("being-filed"), message: z.string() }),
  z.strictObject({ kind: z.literal("not-open"), status: z.enum(["filed", "dropped"]) }),
]);
const Form = z.enum(["done", "blocked"]);
const OutcomeInput = z
  .strictObject({
    outcome_id: text,
    card: text,
    session_id: text.nullable(),
    attempt: z.number().int().nonnegative().nullable(),
    form: z.enum(["done", "held", "blocked"]),
    reason: Form,
    data: EventData,
  })
  .refine((i) => (i.session_id === null) === (i.attempt === null), {
    message: "session_id and attempt must both be set or both be null",
  });
const SessionInput = z.strictObject({ session_id: text });
const Card = z.strictObject({ card: text });
const Key = z.strictObject({ card: text, base: text, tree: text });
const Pair = z.strictObject({ base: text, tree: text });
const Carry = z.strictObject({ card: text, from: Pair, to: Pair });
const Verdict = z.strictObject({ row: NewReviewVerdict });

/** The review tool and model HQ's config names; a null model is the tool's own latest one. */
export const ReviewSettings = z.strictObject({
  tool: ReviewTool,
  model: z.string().nullable(),
  /** The reviewers after the first, in the order they are tried. */
  rest: z.array(z.strictObject({ tool: ReviewTool, model: z.string().nullable() })).optional(),
  /** Returned only when a spec client explicitly asks about the configured evidence host. */
  evidence_at_hq: z.boolean().optional(),
});
export type ReviewSettings = z.infer<typeof ReviewSettings>;
export const ReviewSettingsInput = z.strictObject({
  kind: ReviewKind.optional(),
  evidence_project: z.string().min(1).nullable().optional(),
  evidence_card: CardRef.optional(),
});

const HQ_AUTHORITY_EVENTS = new Set([
  // Keep the retired event reserved in stores created before the protocol was removed.
  "worker.launch-authority",
  "card.landed",
  "verify.started",
  "spec.cap-noticed",
  "spec.cap-asked",
  "spec.cap-reminded",
  "spec.decision",
  "spec.series-reset",
]);

/** An Engineer can record a landing only while building its own card. */
function buildingCaller(store: Store, caller: HqCaller, card: string) {
  const session = caller.kind === "session" ? store.getSession(caller.from) : null;
  if (session?.role !== "engineer") return null;
  if (session.verifier === true || session.tester === true)
    throw new Error("a verifier or tester cannot record a landing");
  if (session.card_id !== card) throw new Error("a building Engineer can record only its own card");
  return session;
}

/** Record the project and HQ checkout authenticated by the building session, not the worker path. */
function sourceOfLanding(
  store: Store,
  caller: HqCaller,
  config: Config,
  input: { readonly card_id: string; readonly repo: string; readonly project?: string },
): LandingSource {
  const builder = buildingCaller(store, caller, input.card_id);
  if (builder === null) return { repo: input.repo, project: input.project };
  const project = builder.project;
  if (project === null)
    throw new Error("the building Engineer has no project on HQ; assign its project and retry");
  const repo = repositoryPath(config, project, builder.repo_key);
  if (repo === undefined)
    throw new Error(
      "the building Engineer's repository is missing from its project on HQ; repair the mapping and retry",
    );
  return { repo, project };
}

function needsCentralReview(
  config: Config,
  store: Store,
  caller: HqCaller,
  card: string | undefined,
  requested: string | null | undefined,
  confirmedLane?: string,
): boolean {
  const session = caller.kind === "session" ? store.getSession(caller.from) : null;
  const project = card !== undefined && session?.card_id === card ? session.project : null;
  // Only HQ has the tracker context needed to bind an issue before its first governed role.
  if (
    card !== undefined &&
    anyLeadPolicy(config, store, card) &&
    knownReviewLane(config, store, card) === undefined &&
    confirmedLane === undefined
  )
    return true;
  if (
    card === undefined ||
    project === null ||
    !Object.hasOwn(config.projects ?? {}, project) ||
    (requested != null && requested !== project)
  ) {
    return Object.values(config.projects ?? {}).some((value) => value.spec?.evidence !== undefined);
  }
  return (
    projectEvidence(config, project) !== undefined ||
    requiresCardEvidenceMembership(config, store, project, card)
  );
}

function reviewLaneOf(
  config: Config,
  store: Store,
  caller: HqCaller,
  card: string | undefined,
  requested: string | null | undefined,
  confirmedLane?: string,
): string | undefined {
  if (card === undefined) return undefined;
  if (
    anyLeadPolicy(config, store, card) &&
    knownReviewLane(config, store, card) === undefined &&
    confirmedLane === undefined
  )
    throw new Error("confirm the issue's tech lead on the coordinator before running its review");
  const session = caller.kind === "session" ? store.getSession(caller.from) : null;
  const lane = reviewLeadLane(
    config,
    store,
    card,
    {
      requested,
      sessionLane: session?.project,
      boundCard: caller.kind === "key" ? caller.card : session?.card_id,
      owner: caller.kind === "owner" || isEmRole(session?.role),
    },
    confirmedLane,
  );
  if (!lane.ok) throw new Error(lane.error);
  return lane.value;
}

/**
 * Every op HQ serves. Later cards add ops here. The review ops come last: four reads that
 * may run twice, and four writes that may not, so a lost reply is never replayed. A write
 * returns `null`, because the client refuses a reply with no value.
 */
/**
 * True when `read` names the recorded worktree of every repo of the card. A card of one
 * repo has nothing to name. Paths from any other read of a card of several repos are no read.
 */
function readEveryRepo(
  store: Store,
  card: string,
  read: readonly { readonly key: string; readonly path: string }[],
): boolean {
  const repos = store.cardRepos(card);
  if (repos.length < 2) return true;
  const rows = store.listWorktrees().filter((row) => row.card_id === card);
  return (
    read.length === repos.length &&
    repos.every((key) => {
      const path = read.find((part) => part.key === key)?.path;
      return rows.some((row) => row.repo_key === key && row.path === path);
    })
  );
}

function reviewCapScope(
  store: Store,
  config: Config,
  caller: HqCaller,
  card: string,
  paths: readonly string[] | null,
  text: string,
): string[] {
  const session = caller.kind === "session" ? store.getSession(caller.from) : null;
  const project =
    session?.card_id === card ? session.project : store.latestSpecEvidenceAttempt(card)?.project;
  return scopeOf(
    store,
    card,
    paths,
    text,
    true,
    evidenceApproval(store, config, card, project ?? null, text),
  );
}

const VerificationInput = z.strictObject({
  row: VerificationRow,
  stage: z.enum(["static", "full"]),
  repo_key: z.string(),
});

const StageCardInput = z.strictObject({
  card: CardRef,
  connection: z.string().min(1),
  from: CardStage,
  to: CardStage,
  cause: z.string().min(1),
});

/** What HQ answers a stage change: whether it changed the row, and the stage the row holds. */
export const StageCardResult = z.strictObject({ changed: z.boolean(), stage: CardStage });

const text1 = z.string().min(1);
const BaseRedKey = z.strictObject({ repo: text1, check: text1 });
const BaseRedOpen = z.strictObject({
  repo: text1,
  commit: text1,
  check: text1,
  evidence: z.string(),
  /** The last lines of the failed base run; an older worker sends none. */
  tail: z.string().optional(),
});
const BaseRedFlaky = z.strictObject({
  repo: text1,
  commit: text1,
  file: text1,
  first: z.string(),
  second: z.string(),
});
const BaseRedTimeout = z.strictObject({
  repo: text1,
  commit: text1,
  ids: z.array(z.string()),
});

export const HQ_OPS: HqOps = {
  ping: {
    idempotent: true,
    input: z.strictObject({}),
    output: HqPing,
    run: (_store, _input, caller) => ({ session_id: caller.sessionId }),
  },
  unreadTlTells: {
    // A read: the ids of the unacked tells to the caller from its own TL.
    idempotent: true,
    input: z.strictObject({}),
    output: z.strictObject({ ids: z.array(z.number().int()) }),
    run: (store, _input, caller) => ({ ids: unackedTlTells(store, caller) }),
  },
  appendEvent: {
    // A write: a repeat adds a second event, so a lost reply is never replayed.
    idempotent: false,
    input: EventInput,
    output: z.strictObject({ id: z.number().int() }),
    run: (store, input) => {
      const i = EventInput.parse(input);
      // Authority comes from the corresponding headquarters entry point.
      if (i.kind === HQ_KEY_EVENT || HQ_AUTHORITY_EVENTS.has(i.kind))
        throw new Error(`${i.kind} events are written by HQ only`);
      return { id: store.appendEvent(i.kind, i.data) };
    },
  },
  stageCard: {
    // A repeat finds the card at the stage already and changes nothing.
    idempotent: true,
    input: StageCardInput,
    output: StageCardResult,
    run: (store, input, caller) => {
      const i = StageCardInput.parse(input);
      const set = store.setCardStage(i.card, i.from, i.to, i.cause, {
        connection: i.connection,
        actor: caller.kind === "session" ? caller.from : "hq",
      });
      return { changed: set.changed, stage: set.stage };
    },
  },
  recordSessionExit: {
    // A repeat finds the session gone and changes nothing.
    idempotent: true,
    input: ExitInput,
    output: z.boolean(),
    run: (store, input) => {
      const i = ExitInput.parse(input);
      return store.recordSessionExit(i.session_id, i.reason);
    },
  },
  recordOutcome: {
    // A repeat of the same outcome id returns the first event id and writes nothing.
    idempotent: true,
    input: OutcomeInput,
    output: z.strictObject({ event_id: z.number().int(), repeated: z.boolean() }),
    run: (store, input) => store.recordOutcome(OutcomeInput.parse(input)),
  },
  sessionAttempt: {
    // A read: the `session.resume` events that define the attempt are written on HQ.
    idempotent: true,
    input: SessionInput,
    output: z.strictObject({ attempt: z.number().int().nonnegative() }),
    run: (store, input) => {
      const { session_id } = SessionInput.parse(input);
      if (store.getSession(session_id) === null)
        throw new Error(`session ${session_id} is unknown`);
      return { attempt: store.sessionAttempt(session_id) };
    },
  },
  recordMerge: {
    idempotent: true,
    input: MergeInput,
    output: z.boolean(),
    run: (store, input, caller) => {
      const landing = MergeInput.parse(input);
      buildingCaller(store, caller, landing.card_id);
      return store.recordMerge(landing);
    },
  },
  getCard: {
    idempotent: true,
    input: CardInput,
    output: CardRow.nullable(),
    run: (store, input) => store.getCard(CardInput.parse(input).card_id),
  },
  recordLanding: {
    idempotent: true,
    input: LandingInput,
    output: z.null(),
    run: (store, input, caller) => {
      const i = LandingInput.parse(input);
      buildingCaller(store, caller, i.card_id);
      store.recordLanding(i.card_id, i.commit);
      return null;
    },
  },
  adoptLanding: {
    // A repeat with the same commit writes only the parts that are missing.
    idempotent: true,
    input: AdoptInput,
    output: z.strictObject({ commit: z.string(), seq: z.number().int().nonnegative() }),
    run: (store, input, caller, config) => {
      const landing = AdoptInput.parse(input);
      return store.adoptLanding(landing, sourceOfLanding(store, caller, config, landing));
    },
  },
  newestLanding: {
    idempotent: true,
    input: CardInput,
    output: z
      .strictObject({ commit: z.string().nullable(), seq: z.number().int().positive() })
      .nullable(),
    run: (store, input) => {
      const n = store.newestLanding(CardInput.parse(input).card_id);
      return n === null ? null : { commit: n.commit, seq: n.seq };
    },
  },
  landingCommit: {
    idempotent: true,
    input: CardInput,
    output: z.string().nullable(),
    run: (store, input) => store.landingCommit(CardInput.parse(input).card_id),
  },
  recordRepoLanding: {
    idempotent: true,
    input: RepoLandingInput,
    output: z.null(),
    run: (store, input, caller) => {
      const landing = RepoLandingInput.parse(input);
      buildingCaller(store, caller, landing.card_id);
      store.recordRepoLanding(landing);
      return null;
    },
  },
  repoLandings: {
    idempotent: true,
    input: z.strictObject({ card: z.string().min(1) }),
    output: z.array(RepoLandingRow),
    run: (store, input) =>
      store.repoLandings(z.strictObject({ card: z.string().min(1) }).parse(input).card),
  },
  finishLanding: {
    idempotent: true,
    input: FinishInput,
    output: z.boolean(),
    run: (store, input, caller, config) => {
      const landing = FinishInput.parse(input);
      return store.finishLanding(landing, sourceOfLanding(store, caller, config, landing));
    },
  },
  landingState: {
    idempotent: true,
    input: CardInput,
    output: LandingStateShape,
    run: (store, input) => landingState(store, CardInput.parse(input).card_id),
  },
  recordChecksWindow: {
    // The first call writes the window and every later one reads it back.
    idempotent: true,
    input: ChecksWindowInput,
    output: ChecksWindow,
    run: (store, input) => recordChecksWindow(store, ChecksWindowInput.parse(input)),
  },
  recordChecksRead: {
    // A repeat adds a second event of the same read, which the readers take as one.
    idempotent: false,
    input: ChecksReadInput,
    output: z.null(),
    run: (store, input) => recordChecksRead(store, ChecksReadInput.parse(input)),
  },
  recordMerged: {
    // A repeat of the same merge appends nothing.
    idempotent: true,
    input: MergedInput,
    output: z.null(),
    run: (store, input) => recordMerged(store, MergedInput.parse(input)),
  },
  getPmvVerdict: {
    idempotent: true,
    input: VerdictKey,
    output: PmvVerdictRow.nullable(),
    run: (store, input) => {
      const i = VerdictKey.parse(input);
      return store.getPmvVerdict(i.card, i.commit);
    },
  },
  cardProofs: {
    idempotent: true,
    input: Card,
    output: z.array(ProofRow),
    run: (store, input) => store.cardProofs(Card.parse(input).card),
  },
  recordProof: {
    // A repeat adds a second proof event; only the newest of a criterion counts.
    idempotent: false,
    input: ProofInput,
    output: z.strictObject({ event_id: z.number().int() }),
    run: (store, input, caller) => {
      const proof = ProofInput.parse(input);
      if (caller.kind !== "session" || store.getSession(caller.from)?.card_id !== proof.card)
        throw new Error("a proof is stored only for the Engineer session of its card");
      return { event_id: store.recordProof({ ...proof, session: caller.from }) };
    },
  },
  hasFullPassOfTree: {
    // A read: whether a full verify of any card passed on the tree.
    idempotent: true,
    input: z.strictObject({ tree: text1 }),
    output: z.boolean(),
    run: (store, input) =>
      store.hasFullPassOfTree(z.strictObject({ tree: text1 }).parse(input).tree),
  },
  recordVerification: {
    // Replaces the row of the same key, so a repeat after a lost reply is harmless.
    idempotent: true,
    input: VerificationInput,
    output: z.strictObject({ stored: z.literal(true) }),
    run: (store, input, caller) => {
      const i = VerificationInput.parse(input);
      // A worker's HQ key is bound to one card's own run and never stores a result.
      if (caller.kind === "key") throw new Error("recordVerification is not for an HQ key");
      const { result } = i.row;
      if (
        result.card_id !== i.row.card_id ||
        result.base_commit !== i.row.base_commit ||
        result.tree_id !== i.row.tree_id ||
        result.passed !== i.row.passed
      )
        throw new Error("the verification row does not match its own result");
      store.putVerification(i.row, i.stage, i.repo_key);
      return { stored: true };
    },
  },
  recordPmvVerdict: {
    // It adds the call's usage to the card's token fields, so a repeat counts it twice.
    idempotent: false,
    input: VerdictInput,
    output: z.union([z.strictObject({ stored: z.literal(true) }), Superseded]),
    run: (store, input, caller) => {
      const i = VerdictInput.parse(input);
      // The verifier named in the payload must be the authenticated session of this call.
      if (caller.kind !== "session" || caller.from !== i.verifier)
        throw new Error("a verdict is stored only for the verifier session that makes the call");
      return store.recordPmvVerdict(i.row, i.usage, i.landing, i.verifier);
    },
  },
  reviewBudget: {
    idempotent: true,
    input: Card,
    output: ReviewBudget,
    run: (store, input) => store.reviewBudget(Card.parse(input).card),
  },
  raiseCap: {
    // It adds rounds to the cap, so a repeat adds them twice.
    idempotent: false,
    input: z.strictObject({
      card: text,
      text: z.string().optional(),
      paths: z.array(z.string()).optional(),
      // The worktree that the caller read for each repo of a card of several repos.
      parts: z.array(z.strictObject({ key: z.string(), path: z.string() })).optional(),
      to: z.number().optional(),
    }),
    output: z.strictObject({
      budget: z.enum(["fix", "rebase"]),
      applied: z.number().int().nonnegative(),
      cap: z.number().int().positive(),
      refused: z.string().optional(),
      landed: z.string().optional(),
      scope: z.array(z.string()).optional(),
      unread: z.boolean().optional(),
    }),
    run: (store, input, caller, config) => {
      const {
        card,
        text: cardText,
        paths: given,
        parts,
        to,
      } = z
        .strictObject({
          card: text,
          text: z.string().optional(),
          paths: z.array(z.string()).optional(),
          parts: z.array(z.strictObject({ key: z.string(), path: z.string() })).optional(),
          to: z.number().optional(),
        })
        .parse(input);
      const whole = readEveryRepo(store, card, parts ?? []);
      const current = whole ? given : undefined;
      // The caller's read of the branch diff is the only source: no fallback to review history.
      const paths = current ?? null;
      const bad = capTargetRefusal(store, card, to);
      if (bad !== undefined) return { budget: "fix", applied: 0, cap: bad.cap, refused: bad.why };
      const held = heldScope(store, card);
      if (current === undefined)
        return {
          budget: "fix",
          applied: 0,
          cap: capOf("normal", store.reviewBudget(card)),
          unread: true,
        };
      if ((paths !== null && paths.length > 0) || held !== null) {
        // Without the card text the scope cannot be checked, so the cap is not raised.
        const scope =
          cardText === undefined
            ? (held ?? paths ?? [])
            : reviewCapScope(store, config, caller, card, paths, cardText);
        if (scope.length > 0 || cardText === undefined) {
          const b = store.reviewBudget(card);
          return { budget: "fix", applied: 0, cap: capOf("normal", b), scope };
        }
        clearScopeHold(store, card);
      }
      return raiseCapBy(store, card, to);
    },
  },
  resetNoVerdictAttempts: {
    // A repeat sets the count to 0 again.
    idempotent: true,
    input: Card,
    output: z.null(),
    run: (store, input) => {
      store.resetNoVerdictAttempts(Card.parse(input).card);
      return null;
    },
  },
  hasVerdictAtOtherBase: {
    idempotent: true,
    input: z.strictObject({ card: text, base: text }),
    output: z.boolean(),
    run: (store, input) => {
      const { card, base } = z.strictObject({ card: text, base: text }).parse(input);
      return store.hasVerdictAtOtherBase(card, base);
    },
  },
  latestReviewVerdictForCard: {
    idempotent: true,
    input: Card,
    output: ReviewVerdictRow.nullable(),
    run: (store, input) => store.latestReviewVerdictForCard(Card.parse(input).card),
  },
  reviewVerdictsForCard: {
    idempotent: true,
    input: Card,
    output: z.array(ReviewVerdictRow),
    run: (store, input) => store.reviewVerdictsForCard(Card.parse(input).card),
  },
  carriedVerdictsForCard: {
    idempotent: true,
    input: Card,
    output: z.array(ReviewVerdictRow),
    run: (store, input) => store.carriedVerdictsForCard(Card.parse(input).card),
  },
  rehearsalGate: {
    // A repeat finds the open request and asks for none: it sets the same wait again.
    idempotent: true,
    input: GateInput,
    output: Gate,
    run: (store, input) => gateRehearsal(store, GateInput.parse(input)),
  },
  rehearsalNotes: {
    idempotent: true,
    input: Card,
    output: z.string(),
    run: (store, input) => reviewNotes(store, Card.parse(input).card),
  },
  reviewPassed: {
    idempotent: true,
    input: Key,
    output: z.boolean(),
    run: (store, input) => {
      const { card, base, tree } = Key.parse(input);
      return store.reviewPassed(card, base, tree);
    },
  },
  recordNoVerdictAttempt: {
    idempotent: false,
    input: Card,
    output: z.null(),
    run: (store, input) => {
      store.recordNoVerdictAttempt(Card.parse(input).card);
      return null;
    },
  },
  recordReviewVerdict: {
    idempotent: false,
    input: Verdict,
    output: z.null(),
    run: (store, input) => {
      store.recordReviewVerdict(Verdict.parse(input).row);
      return null;
    },
  },
  markRebased: {
    idempotent: false,
    input: Card,
    output: z.null(),
    run: (store, input) => {
      store.markRebased(Card.parse(input).card);
      return null;
    },
  },
  findingWaiversForCard: {
    idempotent: true,
    input: Card,
    output: z.array(FindingWaiverRow),
    run: (store, input) => store.findingWaiversForCard(Card.parse(input).card),
  },
  pendingWaiversForCard: {
    idempotent: true,
    input: Card,
    output: z.array(FindingWaiverRow),
    run: (store, input) => store.pendingWaiversForCard(Card.parse(input).card),
  },
  recheckWaiver: {
    // A repeat is refused as not pending, so a lost reply is not replayed.
    idempotent: false,
    input: z.strictObject({
      card: z.string().min(1),
      finding: z.string().min(1),
      kept: z.boolean(),
    }),
    output: z.null(),
    run: (store, input) => {
      const { card, finding, kept } = z
        .strictObject({ card: z.string().min(1), finding: z.string().min(1), kept: z.boolean() })
        .parse(input);
      const res = store.recheckWaiver(card, finding, kept);
      if (res.kind === "refused") throw new Error(res.why);
      return null;
    },
  },
  waiveFinding: {
    // A repeat is refused with `already waived`, but a lost reply is still not replayed.
    idempotent: false,
    input: WaiveFindingInput,
    output: z.strictObject({
      passed: z.strictObject({ base_commit: z.string(), head_tree: z.string() }).nullable(),
    }),
    run: (store, input) => {
      const res = store.waiveFinding(WaiveFindingInput.parse(input));
      if (res.kind === "refused") throw new Error(res.why);
      return { passed: res.passed };
    },
  },
  findingRepliesForCard: {
    idempotent: true,
    input: Card,
    output: z.array(FindingReplyRow),
    run: (store, input) => store.findingRepliesForCard(Card.parse(input).card),
  },
  recordFindingReply: {
    // A repeat adds a second row, so a lost reply is never replayed.
    idempotent: false,
    input: RecordFindingReplyInput,
    output: z.strictObject({ after_row: z.number().int().nonnegative() }),
    run: (store, input) => {
      const res = store.recordFindingReply(RecordFindingReplyInput.parse(input));
      if (res.kind === "refused") throw new Error(res.why);
      return { after_row: res.after_row };
    },
  },
  addFollowup: {
    // A repeat of the same request id returns the first row's id and adds nothing.
    idempotent: true,
    input: AddFollowupInput,
    output: z.strictObject({ id: z.number().int().positive() }),
    run: (store, input) => {
      const i = AddFollowupInput.parse(input);
      return { id: store.addFollowup(i.connection, i.card, i.text, i.request_id) };
    },
  },
  reviewFallbackNotice: {
    // A repeat in the same UTC day sends nothing: the day is the key of the one message.
    idempotent: true,
    input: FallbackTellInput,
    output: z.boolean(),
    run: (store, input) => sendFallbackTell(store, FallbackTellInput.parse(input)),
  },
  addNeed: {
    // A repeat replaces the recipe with the same text and sets the status `missing` again.
    idempotent: true,
    input: AddNeedInput,
    output: z.strictObject({ ok: z.literal(true) }),
    run: (store, input) => {
      const i = AddNeedInput.parse(input);
      store.addNeed(i.repo, i.name, i.install, i.check);
      return { ok: true };
    },
  },
  addMachineNeed: {
    idempotent: true,
    input: AddMachineNeedInput,
    output: z.strictObject({ ok: z.literal(true) }),
    run: (store, input) => {
      const i = AddMachineNeedInput.parse(input);
      store.addMachineNeed(i.name, i.install, i.check, i.machines, i.sudo);
      return { ok: true };
    },
  },
  listNeeds: {
    idempotent: true,
    input: NeedsOfInput,
    output: z.array(NeedRow),
    run: (store, input) => store.listNeeds(NeedsOfInput.parse(input).repo),
  },
  setNeedStatus: {
    idempotent: true,
    input: SetNeedStatusInput,
    output: z.strictObject({ found: z.boolean() }),
    run: (store, input) => {
      const i = SetNeedStatusInput.parse(input);
      return { found: store.setNeedStatus(i.repo, i.name, i.status) };
    },
  },
  listFollowups: {
    idempotent: true,
    input: ListFollowupsInput,
    output: z.array(FollowupRow),
    run: (store, input) => store.listFollowups(ListFollowupsInput.parse(input)),
  },
  dropFollowup: {
    // A repeat finds the row dropped and answers `dropped`, as the first call did.
    idempotent: true,
    input: DropFollowupInput,
    output: DropFollowupOutput,
    run: (store, input) => {
      const i = DropFollowupInput.parse(input);
      const done = store.dropFollowup(i.connection, i.id, i.reason);
      return done.kind === "not-open" && done.status === "dropped" ? { kind: "dropped" } : done;
    },
  },
  reviewSettings: {
    // A read of HQ's config: a worker reviews with HQ's tool and model, not its own.
    idempotent: true,
    input: ReviewSettingsInput,
    output: ReviewSettings,
    run: (store, input, caller, config, context) => {
      const {
        kind,
        evidence_project: requested,
        evidence_card: card,
      } = ReviewSettingsInput.parse(input);
      const confirmedLane = context?.legacyReviewLane;
      const central =
        kind === "spec" && (requested !== undefined || card !== undefined)
          ? needsCentralReview(config, store, caller, card, requested, confirmedLane)
          : undefined;
      const lane =
        central === true
          ? undefined
          : reviewLaneOf(config, store, caller, card, requested, confirmedLane);
      const reviewKind = kind ?? "default";
      // Confirmed legacy settings are a read; the first actual role records its binding.
      const [first, ...rest] =
        (lane === confirmedLane
          ? undefined
          : leadReviewers(config, store, lane, card, reviewKind)) ??
        reviewersOf(config, reviewKind);
      return {
        tool: first?.tool ?? "claude",
        model: first?.model ?? null,
        ...(rest.length > 0 ? { rest } : {}),
        ...(central === undefined ? {} : { evidence_at_hq: central }),
      };
    },
  },
  carryReview: {
    idempotent: false,
    input: Carry,
    output: z.boolean(),
    run: (store, input) => {
      const { card, from, to } = Carry.parse(input);
      return store.carryReview(card, from, to);
    },
  },
  baseRedRow: {
    // A read: the incident row of a check in a repo, or null.
    idempotent: true,
    input: BaseRedKey,
    output: BaseRedRow.nullable(),
    run: (store, input) => {
      const i = BaseRedKey.parse(input);
      return store.baseRed(i.repo, i.check);
    },
  },
  baseRedOpenRows: {
    // A read: the open incident rows of a repo.
    idempotent: true,
    input: z.strictObject({ repo: text1 }),
    output: z.array(BaseRedRow),
    run: (store, input) => store.openBaseRed(z.strictObject({ repo: text1 }).parse(input).repo),
  },
  baseRedOpen: {
    // A repeat finds the row open and adds no row, no event and no message.
    idempotent: true,
    input: BaseRedOpen,
    output: z.strictObject({ opened: z.boolean() }),
    run: (store, input) => {
      const i = BaseRedOpen.parse(input);
      return {
        opened: openIncident(store, i.repo, i.commit, i.check, i.evidence, i.tail ?? ""),
      };
    },
  },
  baseRedRepair: {
    // A read: the tracker id of the open repair card of a repo, or null.
    idempotent: true,
    input: z.strictObject({ repo: text1 }),
    output: z.string().nullable(),
    run: (store, input) => repairCardOf(store, z.strictObject({ repo: text1 }).parse(input).repo),
  },
  baseRedFlaky: {
    // A repeat finds the event noted and adds nothing.
    idempotent: true,
    input: BaseRedFlaky,
    output: z.null(),
    run: (store, input) => {
      const i = BaseRedFlaky.parse(input);
      noteFlakyIn(store, i.repo, i.commit, i.file, i.first, i.second);
      return null;
    },
  },
  baseRedTimeout: {
    // A repeat finds the event noted and adds nothing.
    idempotent: true,
    input: BaseRedTimeout,
    output: z.null(),
    run: (store, input) => {
      const i = BaseRedTimeout.parse(input);
      noteTimeoutIn(store, i.repo, i.commit, i.ids);
      return null;
    },
  },
};

/** Reads the card an input names with `schema`; undefined when the input names none. */
const cardVia =
  <T>(schema: ZodType<T>, pick: (value: T) => string) =>
  (input: unknown): string | undefined => {
    const read = schema.safeParse(input);
    return read.success ? pick(read.data) : undefined;
  };
const byCard = cardVia(z.looseObject({ card: z.string() }), (v) => v.card);
const byCardId = cardVia(z.looseObject({ card_id: z.string() }), (v) => v.card_id);

/**
 * The ops an HQ key may run, each with the way to read the card its input names. `null` is an
 * op with no card: it passes for every key. A key runs the others for its own card only.
 */
export const KEY_OPS: Readonly<Record<string, ((input: unknown) => string | undefined) | null>> = {
  ping: null,
  reviewSettings: null,
  appendEvent: cardVia(
    z.looseObject({ data: z.looseObject({ card: z.string() }) }),
    (v) => v.data.card,
  ),
  stageCard: byCard,
  getCard: byCardId,
  landingCommit: byCardId,
  newestLanding: byCardId,
  repoLandings: byCard,
  landingState: byCardId,
  getPmvVerdict: byCard,
  raiseCap: byCard,
  recordChecksWindow: byCard,
  recordChecksRead: byCard,
  recordMerged: byCard,
};

/** Why an HQ key may not run `op` with `input`, or null when it may. */
export function keyOpRefusal(op: string, input: unknown, card: string | undefined): string | null {
  if (!Object.hasOwn(KEY_OPS, op)) return `${op} is not for an HQ key`;
  const named = KEY_OPS[op];
  if (named === null || named === undefined) return null;
  const got = named(input);
  return got === undefined || got !== card ? `${op} is for card ${card ?? "?"} only` : null;
}

/** The op with this name, by own key: never an inherited one such as `toString`. */
export function hqOpOf(ops: HqOps, name: string): HqOp | undefined {
  return Object.hasOwn(ops, name) ? ops[name] : undefined;
}

/**
 * What the `devd hq` verbs use of the command deps. Named here, not imported: `deps.ts`
 * imports this file for the op table.
 */
type HqVerbDeps = {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly clock: Clock;
  readonly readStdin: () => Promise<string>;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
};

const EXIT_OK = 0;
const EXIT_USAGE = 2;

const OWNER_PROMPT_USAGE = `usage: devd hq owner-prompt --session <id> --role engineer --project <p> --card <card> --uid <uid> [--source person]

Stores an Engineer owner prompt on HQ; the text is on stdin. Prints one JSON line:
{"status":"stored"}, "duplicate", "off" or "zero-retention" (HQ read its own config; the
worker drops the text in each case but "stored"). Internal: a worker calls it over ssh.
`;

const OwnerPromptFlags = z.strictObject({
  session: z.string().min(1),
  role: z.literal("engineer"),
  project: z.string(),
  card: CardId,
  uid: z.string().min(1),
  source: z.literal("person").optional(),
});

/** `devd hq owner-prompt`: stores one Engineer prompt once per `uid`, in one HQ transaction. */
async function ownerPromptCommand(args: readonly string[], deps: HqVerbDeps): Promise<number> {
  const flags = parseFlags(
    args,
    {
      session: { type: "string" },
      role: { type: "string" },
      project: { type: "string" },
      card: { type: "string" },
      uid: { type: "string" },
      source: { type: "string" },
    },
    OwnerPromptFlags,
  );
  if (!flags.ok) {
    deps.err(`devd hq owner-prompt: ${flags.error}\n${OWNER_PROMPT_USAGE}`);
    return EXIT_USAGE;
  }
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`devd hq owner-prompt: ${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  const opened = Store.openIn(home, config.value, deps.clock);
  if (!opened.ok) {
    deps.err(`devd hq owner-prompt: ${describeStoreError(opened.error)}\n`);
    return EXIT_USAGE;
  }
  const store = opened.value;
  try {
    const text = await deps.readStdin();
    const { session, project, card, uid, source } = flags.value;
    answerFromOwnerText(store, text, { requireReplyWord: true });
    const reply = store.ingestEngineerPrompt(
      {
        uid,
        session_id: session,
        project,
        card_id: card,
        text,
        ...(source === undefined ? {} : { source }),
      },
      () => readOwnerPromptPolicy(home),
    );
    deps.out(`${JSON.stringify({ status: reply.status })}\n`);
    return EXIT_OK;
  } catch (e) {
    deps.err(`devd hq owner-prompt: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  } finally {
    store.close();
  }
}

/** `devd hq <verb>`: the verbs a worker runs on HQ that take their input as arguments and stdin. */
export async function hqCommand(args: readonly string[], deps: HqVerbDeps): Promise<number> {
  const [verb, ...rest] = args;
  if (verb === "owner-prompt") return ownerPromptCommand(rest, deps);
  deps.err(`devd hq: unknown verb "${verb ?? ""}"; known verbs: owner-prompt\n`);
  return EXIT_USAGE;
}
