/**
 * devd's own acceptance of a landing: a pmv result that holds, or a real override. Kept apart
 * from accept.ts so the tracker readers can judge a tracker Done without an import cycle.
 */
import { z } from "zod";
import { CardId } from "../core/ids.ts";
import { PmvVerdictRow, type Store } from "../core/store.ts";
import { notPassed, UNANSWERED, waivedReasons } from "../pmv/pmv.ts";
import { storedVerifierCriteria } from "../pmv/report.ts";

/** The shared check of the newest verdict for this exact landing; never a tracker write. */
export function holdingRefusal(
  waived: ReadonlyMap<number, string>,
  card: string,
  commit: string,
  v: PmvVerdictRow | null,
): string | null {
  const short = commit.slice(0, 12);
  if (v === null)
    return `card ${card} has no PASS post-merge verdict for landed commit ${short}; the verifier reports it when the landed environment shows the commit`;
  if (v.verdict === "PASS") return null;
  const failed = failedCriteria(v.criteria);
  if (failed !== null) {
    const open = failed.filter((n) => !waived.has(n));
    if (open.length === 0) return null;
    return refusedAfterCheck(card, short, `criteria ${open.join(", ")} failed or unanswered`);
  }
  return refusedAfterCheck(card, short, "criteria unreadable");
}

function refusedAfterCheck(card: string, short: string, which: string): string {
  return `card ${card} failed the post-merge check at ${short}: ${which}`;
}

const CriteriaList = z.array(
  z.object({ n: z.number(), verdict: z.enum(["PASS", "FAIL", "CANNOT_JUDGE", UNANSWERED]) }),
);

/** The numbers of the FAIL entries, or null when the list is unreadable or has none. */
export function failedCriteria(criteria: string): number[] | null {
  let json: unknown;
  try {
    json = JSON.parse(criteria);
  } catch {
    return null;
  }
  const list = CriteriaList.safeParse(json);
  if (!list.success) return null;
  const failed = list.data.filter(notPassed).map((c) => c.n);
  return failed.length === 0 ? null : failed;
}

/**
 * True when an actor recorded a Done decision for this landing. devd no longer writes an
 * override with actor `tracker`; the ones it wrote before stand, so a card closed then is not
 * checked again. Only overrides after the card's newest `card.landed` count: a new landing of the same commit
 * with other repo commits needs its own decision.
 */
export function doneOverride(
  store: Store,
  card: string,
  commit: string,
  connection: string,
): boolean {
  let found = false;
  store.eachEventNewestFirst(
    "card.override",
    { card, connection, landing: commit, action: "done" },
    () => {
      found = true;
      return false;
    },
    store.eventWhere("card.landed", { card }, "newest")?.id ?? 0,
  );
  return found;
}

/** The merge and the checks a merge-only acceptance rests on. */
export type MergeEvidence = {
  readonly commit: string;
  /** The head of the pull request that was merged, and the head the checks were read at. */
  readonly head: string;
  /** The rule `devd ship` read the checks by. */
  readonly rule: string;
  /** The id of the `ship.checks-read` event. */
  readonly checksEvent: number;
};

/**
 * The stored merge and check reads that let a card with nothing for a verifier to check be accepted
 * on its merge, or null. They hold when the card landed in at most one repository, its stored
 * criteria are readable and none needs a verifier, and its newest `ship.merged` event names the
 * landing commit and no environment. A `ship.checks-read` event of that head with outcome `merge`
 * must exist too. Both events must lie between the card's previous `card.landed` event and its
 * newest, so a later landing of the same commit does not reuse them. Reads only.
 */
export function mergeEvidence(store: Store, card: string): MergeEvidence | null {
  try {
    const commit = store.landingCommit(CardId.parse(card));
    if (commit === null || store.repoLandings(card).length > 1) return null;
    const criteria = storedVerifierCriteria(store, card);
    if (!criteria.ok || criteria.value.length > 0) return null;
    const landed: number[] = [];
    store.eachEventNewestFirst(
      "card.landed",
      { card },
      (e) => {
        landed.push(e.id);
        return landed.length < 2;
      },
      0,
      2,
    );
    const newest = landed[0];
    if (newest === undefined) return null;
    const previous = landed[1] ?? 0;
    const between = (id: number) => id > previous && id < newest;
    const merged = store.eventWhere("ship.merged", { card }, "newest");
    if (
      merged === null ||
      !between(merged.id) ||
      merged.data.merge_commit !== commit ||
      merged.data.no_environment !== true ||
      typeof merged.data.head !== "string"
    )
      return null;
    // The newest matching read inside the landing's interval: a read outside it never hides one.
    const reads: { id: number; rule: unknown }[] = [];
    store.eachEventNewestFirst(
      "ship.checks-read",
      { card, head: merged.data.head, outcome: "merge" },
      (e) => {
        if (e.id >= newest) return true;
        reads.push({ id: e.id, rule: e.data.rule });
        return false;
      },
      previous,
    );
    const found = reads[0];
    if (found === undefined || typeof found.rule !== "string") return null;
    return { commit, head: merged.data.head, rule: found.rule, checksEvent: found.id };
  } catch {
    return null;
  }
}

/**
 * True when the card may be accepted on its merge and the checks of the merged head. The caller
 * says whether the repo config read now still has no `pmv_environment`, as a value or as a read
 * that runs only once the stored evidence holds.
 */
export function mergeOnlyHolds(
  store: Store,
  card: string,
  option: { readonly noEnvironmentNow: boolean | (() => boolean) },
): boolean {
  if (mergeEvidence(store, card) === null) return false;
  const now = option.noEnvironmentNow;
  return typeof now === "function" ? now() : now;
}

/**
 * True when `accept` stored a merge-only acceptance of the card's landing commit on this
 * connection after the card's newest `card.landed` event.
 */
function mergeOnlyAccepted(store: Store, card: string, connection: string): boolean {
  try {
    const commit = store.landingCommit(CardId.parse(card));
    if (commit === null) return false;
    const landed = store.eventWhere("card.landed", { card }, "newest")?.id ?? 0;
    const e = store.eventWhere(
      "card.accepted",
      { card, connection, commit, kind: "merge-only" },
      "newest",
    );
    return e !== null && e.id > landed;
  } catch {
    return false;
  }
}

/**
 * True when devd landed the card and its own record does not accept that landing: no pmv
 * result that holds and no real override. A tracker Done of such a card is not acceptance,
 * because other writers (a code-host integration, automations, people) set it. False for a
 * card with no landing; true when the record cannot be read.
 */
export function outsideDone(store: Store, card: string, connection: string): boolean {
  return outsideReason(store, card, connection) !== null;
}

/**
 * Why devd's own record does not accept the card's landing, as the `holdingRefusal` text, or
 * null when it accepts it or the card has no landing. A record that cannot be read gives a
 * text too, so `outsideDone` and a refusal line use one source.
 */
export function outsideReason(store: Store, card: string, connection: string): string | null {
  try {
    const commit = store.landingCommit(CardId.parse(card));
    if (commit === null) return null;
    if (doneOverride(store, card, commit, connection)) return null;
    if (mergeOnlyAccepted(store, card, connection)) return null;
    const verdict = store.getPmvVerdict(card, commit);
    return holdingRefusal(waivedReasons(store, card, commit), card, commit, verdict);
  } catch {
    return `card ${card} has a landing that devd's record cannot be read for`;
  }
}

/** What HQ's store knows of the card's newest landing, read in one step. */
export type LandingState = {
  readonly commit: string | null;
  readonly verdict: PmvVerdictRow | null;
  /** The criteria waived for that landing. */
  readonly waived: readonly number[];
  /** True when a `card.done` event is above the newest `card.landed`. */
  readonly done: boolean;
  /** True when the stored merge evidence of `mergeEvidence` holds; the caller reads the environment. */
  readonly merge?: boolean | undefined;
  /** True when `accept` stored a merge-only acceptance of this landing. */
  readonly mergeAccepted?: boolean | undefined;
};

export const LandingStateShape = z.strictObject({
  commit: z.string().nullable(),
  verdict: PmvVerdictRow.nullable(),
  waived: z.array(z.number()),
  done: z.boolean(),
  merge: z.boolean().optional(),
  mergeAccepted: z.boolean().optional(),
});

/** The landed commit, its verdict, its waived criteria and the done flag of one card. */
export function landingState(store: Store, card: string): LandingState {
  const commit = store.landingCommit(CardId.parse(card));
  if (commit === null) return { commit, verdict: null, waived: [], done: store.hasCardDone(card) };
  const verdict = store.getPmvVerdict(card, commit);
  const connection = store.eventWhere("card.landed", { card }, "newest")?.data.connection;
  return {
    commit,
    verdict,
    waived: [...waivedReasons(store, card, commit).keys()],
    done: store.hasCardDone(card),
    merge: mergeEvidence(store, card) !== null,
    mergeAccepted: typeof connection === "string" && mergeOnlyAccepted(store, card, connection),
  };
}
