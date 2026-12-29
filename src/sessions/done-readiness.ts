import { CardId } from "../core/ids.ts";
import { err, ok, type Result } from "../core/result.ts";
import { failedCriteria, holdingRefusal, type LandingState } from "../flow/acceptance.ts";

/**
 * Why a direct-mode landing may not be finished yet, or null when it may; a failed read is an
 * error. Reads only. A card
 * with no landing row (pr mode) is never refused. Only a verdict keyed to the landed
 * commit counts. A FAIL verdict is accepted when every failed criterion has a `pmv.waived`
 * event for this card and commit. A failed criterion is an entry that is an object with a
 * numeric `n` and `verdict === "FAIL"`; any other entry anywhere in the array makes the list
 * unreadable.
 */
export async function pmvCheck(
  deps: {
    readonly ledger: {
      readonly landingState: (card: CardId) => Promise<Result<LandingState, string>>;
    };
  },
  card: string,
): Promise<Result<string | null, string>> {
  const state = await deps.ledger.landingState(CardId.parse(card));
  if (!state.ok) return err(state.error);
  return ok(stateRefusal(state.value, card));
}

/**
 * Why the landing of `state` does not hold yet, or null; a card with no landing never. A card
 * whose stored merge evidence holds is accepted when the caller's environment read shows no
 * `pmv_environment` now (`noEnvironmentNow`), or when `accept` stored its merge-only acceptance.
 */
export function stateRefusal(
  state: LandingState,
  card: string,
  option: { readonly noEnvironmentNow?: boolean } = {},
): string | null {
  if (state.commit === null) return null;
  if (state.mergeAccepted === true || (state.merge === true && option.noEnvironmentNow === true))
    return null;
  return holdingRefusal(waivedMap(state), card, state.commit, state.verdict);
}

const waivedMap = (state: LandingState): ReadonlyMap<number, string> =>
  new Map(state.waived.map((n) => [n, "waived"]));

/**
 * The failed criteria of the newest landing that no waiver covers. No verdict, or a `card.done`
 * after the landing, gives none.
 */
export function openCriteria(state: LandingState): number[] {
  const { commit, verdict } = state;
  if (commit === null || verdict === null || state.done) return [];
  if (holdingRefusal(waivedMap(state), verdict.card_id, commit, verdict) === null) return [];
  return (failedCriteria(verdict.criteria) ?? []).filter((n) => !state.waived.includes(n));
}

/** True when `openCriteria` is not empty. */
export const openFailure = (state: LandingState): boolean => openCriteria(state).length > 0;

/** `pmvCheck` as one string: a failed read is a refusal too. */
export async function pmvRefusal(
  deps: Parameters<typeof pmvCheck>[0],
  card: string,
): Promise<string | null> {
  const check = await pmvCheck(deps, card);
  return check.ok ? check.value : check.error;
}
