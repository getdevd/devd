import {
  decodeWith,
  type FoldDef,
  isBoolean,
  isNumber,
  isString,
  mapOf,
  record,
} from "../fold-state.parser.ts";

/** The newest `card.done` or `card.moved` event of one card. */
export type EndedEntry = {
  /** The time (ms) of that event. */
  at: number;
  /** True when that event ended the card. */
  ended: boolean;
};

const isEntry = record<EndedEntry>({ at: isNumber, ended: isBoolean });

/**
 * By card, the time of its newest `card.done` or `card.moved` event and whether that event
 * ended the card: a `card.done`, or a move to done or canceled. Any other move opens the card
 * again. An event with no card is left out.
 */
export const endedCardsFold: FoldDef<Map<string, EndedEntry>> = {
  name: "ended-cards",
  version: 1,
  kinds: ["card.done", "card.moved"],
  init: () => new Map(),
  step(byCard, e) {
    const { card, state } = e.data;
    if (typeof card !== "string") return;
    byCard.set(card, {
      at: e.at,
      ended: e.kind === "card.done" || state === "done" || state === "canceled",
    });
  },
  encode: (byCard) => byCard,
  decode: decodeWith("ended-cards", mapOf(isString, isEntry)),
};
