import { storedRecords } from "../core/card-criteria.ts";
import { CardId } from "../core/ids.ts";
import type { Store } from "../core/store.ts";
import { criterionHash } from "../pmv/pmv.ts";
import { storedVerifierCriteria } from "../pmv/report.ts";

/** The cause of a `verify.reopened` that devd wrote when a corrected criterion passed its text review. */
export const CRITERIA_TEXT_CAUSE = "criteria-text";

/**
 * The hash of each criterion of the card's stored text, by number: the text that a verifier
 * started now will judge. Undefined when the card has no readable criteria.
 */
export function criteriaHashes(store: Store, card: string): Record<string, string> | undefined {
  const records = storedRecords(store.criteriaOf(card));
  if (!records.ok) return undefined;
  const hashes: Record<string, string> = {};
  for (const c of records.value) {
    const hash = criterionHash(records.value, c.n);
    if (hash !== null) hashes[String(c.n)] = hash;
  }
  return hashes;
}

/** An idle stop holds only its own landing until a leader reopens verification. */
export function idleVerificationPause(store: Store, card: string) {
  const landing = store.newestLanding(card);
  const commit = landing?.commit ?? store.landingCommit(CardId.parse(card));
  const seq = landing?.seq ?? 0;
  const reopened = store.cardEventsOfKind(card, "verify.reopened").at(-1)?.id ?? 0;
  return (
    store
      .landedEventsOfKind(card, "verify.idle-paused")
      .findLast(
        (e) =>
          typeof e.data.started === "number" &&
          e.data.started > reopened &&
          e.data.seq === seq &&
          e.data.commit === commit,
      ) ?? null
  );
}

/** The number of landings of the card that failed their verifier round, since the TL last reopened it. */
export function failedRounds(store: Store, card: string): number {
  // A reopen that devd wrote for a corrected criterion keeps the count: only a person resets it.
  const floor =
    store
      .cardEventsOfKind(card, "verify.reopened")
      .findLast((e) => e.data.cause !== CRITERIA_TEXT_CAUSE)?.id ?? 0;
  // A landing is one `seq`: a fix in a second repository keeps the primary commit.
  const landings = store
    .cardEventsOfKind(card, "pmv.verdict")
    .filter((e) => e.id > floor && e.data.verdict === "FAIL")
    .map((e) => (typeof e.data.seq === "number" ? `seq:${e.data.seq}` : `commit:${e.data.commit}`));
  return new Set(landings).size;
}

/** True when the card's failed rounds ended in a hand-off to the TL that no `reopen` followed. */
export function handedToTl(store: Store, card: string): boolean {
  const handed = store.cardEventsOfKind(card, "verify.handed").at(-1)?.id ?? 0;
  const reopened = store.cardEventsOfKind(card, "verify.reopened").at(-1)?.id ?? 0;
  return handed > reopened;
}

/**
 * True when the card's running Engineer (not a verifier) began its run after the card's newest
 * landing: a resume made it build a follow-up, so the landing is not released to a verifier now.
 */
export function buildsFollowUp(store: Store, card: string): boolean {
  const landedAt = store.newestLandingAt(card);
  if (landedAt === null) return false;
  return store
    .runningSessions()
    .some(
      (r) =>
        r.role === "engineer" &&
        r.card_id === card &&
        r.verifier !== true &&
        Math.max(r.started_at, r.resumed_at ?? 0) > landedAt,
    );
}

/**
 * True when the card landed, has criteria for a verifier and has no PASS verdict yet: its
 * Engineer is idle by design until devd starts the verifier, so no idle rule nudges or stops it.
 */
export function awaitsVerifier(store: Store, card: string): boolean {
  if (buildsFollowUp(store, card)) return false;
  const commit = CardId.safeParse(card).success ? store.landingCommit(CardId.parse(card)) : null;
  if (commit === null || store.getPmvVerdict(card, commit)?.verdict === "PASS") return false;
  const wanted = storedVerifierCriteria(store, card);
  return wanted.ok && wanted.value.length > 0;
}

/**
 * Records the start of a verifier, once per session. The tick and a hand spawn both call it, so
 * a report is accepted against the start of its own session. The spawn builds the verifier's
 * prompt from the newest landing and records that landing first; a later call for the same
 * session keeps it. The landing argument is the fallback of a caller whose spawn recorded none.
 */
export function recordVerifyStarted(
  store: Store,
  card: string,
  session: string,
  landing?: { commit: string; seq: number },
): void {
  if (store.eventWhere("verify.started", { card, session }, "newest") !== null) return;
  const newest = store.newestLanding(card);
  const commit = landing?.commit ?? newest?.commit;
  if (commit == null) return;
  store.appendEvent("verify.started", {
    card,
    commit,
    round: failedRounds(store, card) + 1,
    seq: landing?.seq ?? newest?.seq ?? 0,
    session,
    ...definedHashes(store, card),
  });
  store.claimLandedCard(card, commit, session);
}

/** The `criteria_hashes` field of a `verify.started` event: the text that the verifier will judge. */
export function definedHashes(
  store: Store,
  card: string,
): { criteria_hashes?: Record<string, string> } {
  const criteria_hashes = criteriaHashes(store, card);
  return criteria_hashes === undefined ? {} : { criteria_hashes };
}
