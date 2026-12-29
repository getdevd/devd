import type { ZodType } from "zod";
import { z } from "zod";
import type { HqCall } from "../cli/hq-call.ts";
import { hqStore } from "../cli/hq-call.ts";
import { HQ_OPS } from "../cli/hq-ops.ts";
import type { Clock } from "../core/clock.ts";
import type { CardId } from "../core/ids.ts";
import { err, ok, type Result } from "../core/result.ts";
import {
  type AdoptedLanding,
  type CardClass,
  CardRow,
  type PmvVerdictInput,
  PmvVerdictRow,
  ProofRow,
  type RepoLandingInput,
  RepoLandingRow,
  type SessionUsage,
  type Store,
  type Superseded,
  type VerificationRow,
} from "../core/store.ts";
import { type LandingState, LandingStateShape, landingState } from "../flow/acceptance.ts";
import {
  type ChecksReadInput,
  ChecksWindow,
  type ChecksWindowInput,
  type MergedInput,
  recordChecksRead,
  recordChecksWindow,
  recordMerged,
} from "./checks-records.ts";

const SupersededShape = z.strictObject({ superseded: z.literal(true) });

/** The text of a failed ledger call: `HQ down, retry`, or `... may have run: ...`. */
type LedgerResult<T> = Promise<Result<T, string>>;

/**
 * The facts of a landing: the merge, the landed commit and the post-merge verdict. They
 * live in HQ's store; a worker reaches them through HQ, HQ itself uses its own store.
 */
export type LandedLedger = {
  /** Writes the landing once; true when this call wrote it. */
  recordMerge(landing: {
    readonly card_id: CardId;
    readonly repo: string;
    readonly merge_time: number;
    readonly card_class: CardClass;
  }): LedgerResult<boolean>;
  getCard(cardId: CardId): LedgerResult<CardRow | null>;
  recordLanding(cardId: CardId, commit: string): LedgerResult<void>;
  /**
   * Records a landing that `devd ship` did not make and returns the card's landing commit and
   * the `seq` of its newest landing: a landing of another commit is kept and returned. Safe to
   * repeat.
   */
  adoptLanding(landing: {
    readonly card_id: CardId;
    readonly commit: string;
    readonly repo: string;
    readonly merge_time: number;
    readonly card_class: CardClass;
    readonly connection: string;
    readonly project: string;
  }): LedgerResult<AdoptedLanding>;
  landingCommit(cardId: CardId): LedgerResult<string | null>;
  /** The `seq` and commit of the card's newest landing, or null when it has none. */
  newestLanding(cardId: CardId): LedgerResult<{ seq: number; commit: string | null } | null>;
  /** Writes the landing of one repo of a card of several repositories. Safe to repeat. */
  recordRepoLanding(landing: RepoLandingInput): LedgerResult<void>;
  repoLandings(card: string): LedgerResult<RepoLandingRow[]>;
  /** The card-level landing once every repo has merged; writes only what is missing. */
  finishLanding(landing: {
    readonly card_id: CardId;
    readonly commit: string;
    readonly repo: string;
    readonly merge_time: number;
    readonly card_class: CardClass;
    readonly connection: string;
  }): LedgerResult<boolean>;
  /**
   * The late-check window of the card's head, written on the first call and read back on later
   * ones: the later of the newest push and the pull request's creation, and that plus the window.
   */
  recordChecksWindow(input: z.infer<typeof ChecksWindowInput>): LedgerResult<ChecksWindow>;
  /** Appends a `ship.checks-read` event: what `devd ship` read when it refused or merged. */
  recordChecksRead(input: ChecksReadInput): LedgerResult<void>;
  /** Appends a `ship.merged` event unless the same merge is recorded. */
  recordMerged(input: MergedInput): LedgerResult<void>;
  /** Whether a full verification of any card passed on the tree of a commit of this repo. */
  hasFullPass(tree: string): LedgerResult<boolean>;
  /** Stores the full pass of a commit that no card's own verify covers: main after a merge. */
  recordFullPass(row: VerificationRow): LedgerResult<void>;
  getPmvVerdict(card: string, commit: string): LedgerResult<PmvVerdictRow | null>;
  /** The newest Engineer proof of each criterion of the card, in criterion order. */
  cardProofs(card: string): LedgerResult<ProofRow[]>;
  /** The landed commit, its verdict, its waived criteria and the done flag, in one read. */
  landingState(cardId: CardId): LedgerResult<LandingState>;
  /**
   * Adds `usage` to the card's token fields: not safe to repeat. With `landing`, HQ writes
   * nothing when the card's newest landing has another `seq`.
   */
  recordPmvVerdict(
    row: PmvVerdictInput,
    usage: SessionUsage,
    landing: number | undefined,
    verifier: string,
  ): LedgerResult<{ stored: true } | Superseded>;
};

/** The ledger of a machine that is HQ: the local store. */
export function localLedger(store: Store, project?: string): LandedLedger {
  const done = async <T>(value: T): LedgerResult<T> => ok(value);
  // A store error becomes an error result: a record that cannot be written stops the merge.
  const guarded = async <T>(write: () => T): LedgerResult<T> => {
    try {
      return ok(write());
    } catch (e) {
      return err(e instanceof Error ? e.message : String(e));
    }
  };
  return {
    recordMerge: (l) => done(store.recordMerge(l)),
    getCard: (id) => done(store.getCard(id)),
    recordLanding: async (id, commit) => {
      store.recordLanding(id, commit);
      return ok(undefined);
    },
    adoptLanding: (l) => done(store.adoptLanding(l)),
    landingCommit: (id) => done(store.landingCommit(id)),
    newestLanding: (id) => {
      const n = store.newestLanding(id);
      return done(n === null ? null : { seq: n.seq, commit: n.commit });
    },
    recordRepoLanding: async (l) => {
      store.recordRepoLanding(l);
      return ok(undefined);
    },
    repoLandings: (card) => done(store.repoLandings(card)),
    finishLanding: (l) => done(store.finishLanding(l, { repo: l.repo, project })),
    recordChecksWindow: (i) => guarded(() => recordChecksWindow(store, i)),
    recordChecksRead: async (i) => {
      const res = await guarded(() => recordChecksRead(store, i));
      return res.ok ? ok(undefined) : res;
    },
    recordMerged: async (i) => {
      const res = await guarded(() => recordMerged(store, i));
      return res.ok ? ok(undefined) : res;
    },
    hasFullPass: (tree) => guarded(() => store.hasFullPassOfTree(tree)),
    recordFullPass: async (row) => {
      const res = await guarded(() => store.putVerification(row, "full", ""));
      return res.ok ? ok(undefined) : res;
    },
    getPmvVerdict: (card, commit) => done(store.getPmvVerdict(card, commit)),
    cardProofs: (card) => done(store.cardProofs(card)),
    landingState: (id) => done(landingState(store, id)),
    recordPmvVerdict: async (row, usage, landing, verifier) => {
      try {
        return ok(store.recordPmvVerdict(row, usage, landing, verifier));
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  };
}

/** The ledger of a session on a worker: every call runs on HQ's store. */
export function hqLedger(call: HqCall, clock: Clock): LandedLedger {
  const run = async <T>(name: string, input: unknown, shape: ZodType<T>): LedgerResult<T> => {
    const res = await hqStore(call, clock, HQ_OPS, name, input);
    if (!res.ok) return err(res.error.message);
    const checked = shape.safeParse(res.value);
    return checked.success ? ok(checked.data) : err(`the HQ value does not fit: ${name}`);
  };
  const unit = async (name: string, input: unknown): LedgerResult<void> => {
    const res = await run(name, input, z.null());
    return res.ok ? ok(undefined) : res;
  };
  return {
    recordMerge: (l) => run("recordMerge", l, z.boolean()),
    getCard: (id) => run("getCard", { card_id: id }, CardRow.nullable()),
    recordLanding: (id, commit) => unit("recordLanding", { card_id: id, commit }),
    adoptLanding: (l) =>
      run("adoptLanding", l, z.strictObject({ commit: z.string(), seq: z.number() })),
    landingCommit: (id) => run("landingCommit", { card_id: id }, z.string().nullable()),
    newestLanding: (id) =>
      run(
        "newestLanding",
        { card_id: id },
        z.strictObject({ seq: z.number(), commit: z.string().nullable() }).nullable(),
      ),
    recordRepoLanding: (l) => unit("recordRepoLanding", l),
    repoLandings: (card) => run("repoLandings", { card }, z.array(RepoLandingRow)),
    // An HQ of an earlier build answers null: it wrote a `card.landed` only for a new landing.
    finishLanding: async (l) => {
      const res = await run("finishLanding", l, z.boolean().nullable());
      return res.ok ? ok(res.value ?? true) : res;
    },
    landingState: (id) => run("landingState", { card_id: id }, LandingStateShape),
    recordChecksWindow: (i) => run("recordChecksWindow", i, ChecksWindow),
    recordChecksRead: (i) => unit("recordChecksRead", i),
    recordMerged: (i) => unit("recordMerged", i),
    hasFullPass: (tree) => run("hasFullPassOfTree", { tree }, z.boolean()),
    recordFullPass: async (row) => {
      const res = await run(
        "recordVerification",
        { row, stage: "full", repo_key: "" },
        z.strictObject({ stored: z.literal(true) }),
      );
      return res.ok ? ok(undefined) : res;
    },
    getPmvVerdict: (card, commit) =>
      run("getPmvVerdict", { card, commit }, PmvVerdictRow.nullable()),
    cardProofs: (card) => run("cardProofs", { card }, z.array(ProofRow)),
    // An HQ of an earlier build answers null: it stored the verdict.
    recordPmvVerdict: async (row, usage, landing, verifier) => {
      const res = await run(
        "recordPmvVerdict",
        { row, usage, verifier, ...(landing === undefined ? {} : { landing }) },
        z.union([z.strictObject({ stored: z.literal(true) }), SupersededShape, z.null()]),
      );
      // The fallback is typed, not asserted.
      const stored: { stored: true } = { stored: true };
      return res.ok ? ok(res.value ?? stored) : res;
    },
  };
}
