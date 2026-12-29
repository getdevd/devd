import type { SessionRow, Store } from "../core/store.ts";
import { isRehearsalSession } from "./rehearsal.ts";

/** One card of a release session: the card and the commit of the landing it was started for. */
export type ReleaseCard = { readonly card: string; readonly commit: string; readonly seq: number };

/** True when the TL reopened the card after `at`: its stored verdict is then old. */
const reopenedSince = (store: Store, card: string, at: number): boolean =>
  (store.cardEventsOfKind(card, "verify.reopened").at(-1)?.at ?? 0) > at;

/** When the current run of a session began: its start, or its last resume. */
export const runStart = (row: SessionRow): number => Math.max(row.started_at, row.resumed_at ?? 0);

/** The release session that the newest start of `card` joined as a member, if the card is not its lead. */
export function releaseSessionOf(store: Store, card: string): string | null {
  const started = store.cardEventsOfKind(card, "verify.started").at(-1)?.data;
  if (typeof started?.release !== "string" || typeof started.session !== "string") return null;
  return store.getSession(started.session)?.card_id === card ? null : started.session;
}

/** The card's running verifier session, if any: its own, or the release session that holds it. */
export function verifierOf(store: Store, card: string): SessionRow | undefined {
  const running = store.runningSessions();
  // A rehearsal session is not the verifier of a landing: it holds no verdict and no start.
  const own = running.find(
    (r) =>
      r.role === "engineer" &&
      r.card_id === card &&
      r.verifier === true &&
      !isRehearsalSession(store, r.session_id),
  );
  if (own !== undefined) return own;
  const shared = releaseSessionOf(store, card);
  return shared === null
    ? undefined
    : running.find((r) => r.session_id === shared && r.verifier === true);
}

/** The cards that the release session `session` was started for; empty for a one-card session. */
function releaseCardsOf(store: Store, session: string): ReleaseCard[] {
  const list: unknown = store.eventWhere("verify.batch", { session }, "newest")?.data.cards;
  if (!Array.isArray(list)) return [];
  return list.flatMap((c) =>
    typeof c?.card === "string" && typeof c.commit === "string"
      ? [{ card: c.card, commit: c.commit, seq: Number(c.seq) }]
      : [],
  );
}

/** A reopened verdict or one predating its running verifier cannot drive a handoff. */
export function currentVerificationVerdict(
  store: Store,
  card: string,
  commit: string,
  live = verifierOf(store, card),
): ReturnType<Store["getPmvVerdict"]> {
  const verdict = store.getPmvVerdict(card, commit);
  if (verdict === null || reopenedSince(store, card, verdict.at)) return null;
  return live !== undefined && verdict.at <= runStart(live) ? null : verdict;
}

/**
 * The cards of the release session `row` that have no verdict that `currentVerificationVerdict`
 * accepts. A card that landed again is no longer this session's: its report would be refused.
 * A card that is Done is not counted.
 */
export function membersWithoutVerdict(store: Store, row: SessionRow): string[] {
  return releaseCardsOf(store, row.session_id)
    .filter(
      (c) =>
        store.newestLanding(c.card)?.commit === c.commit &&
        !store.hasCardDone(c.card) &&
        currentVerificationVerdict(store, c.card, c.commit, row) === null,
    )
    .map((c) => c.card);
}
