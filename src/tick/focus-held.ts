import {
  focusRefusal,
  focusSet,
  focusSteps,
  isClosedState,
  keyIn,
  type OpenConnection,
} from "../trackers/cards.ts";

/**
 * The keys and ids of the open cards that the owner focus refuses, by `focusRefusal` with the steps of
 * the open cards (the rule the ready list and the groom use). With no focus list, or when the
 * tracker read fails, no card is held: the notices then behave as they do without a focus.
 */
export async function focusHeld(open: OpenConnection): Promise<Set<string>> {
  const held = new Set<string>();
  if (!focusSet(open)) return held;
  const states = await open.tracker.states();
  if (!states.ok) return held;
  const ids = states.value.filter((st) => !isClosedState(open, st)).map((st) => st.id);
  const cards = await open.tracker.cardsInStates(ids);
  if (!cards.ok) return held;
  const steps = focusSteps(open, cards.value);
  // A card is stored by its key, or by its bare id in a store that predates keys.
  for (const c of cards.value)
    if (focusRefusal(open, c, steps) !== null) held.add(c.id).add(keyIn(open, c.id));
  return held;
}
