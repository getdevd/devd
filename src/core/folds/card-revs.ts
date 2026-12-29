import {
  decodeWith,
  either,
  type FoldDef,
  isNumber,
  isString,
  isUndefined,
  mapOf,
  record,
  setOf,
} from "../fold-state.parser.ts";

/** The text read row of one card. */
type CardRevs = {
  /** The last numeric `rev` of a `card.text-read` row. */
  read: number | undefined;
};

export type CardRevsState = {
  readonly byCard: Map<string, CardRevs>;
  /** Each card with a `card.text-rev` row, in the order of its first. */
  readonly cards: Set<string>;
};

const isNumberOrNone = either(isNumber, isUndefined);
const isRevs = record<CardRevs>({
  read: isNumberOrNone,
});
const isState = record<CardRevsState>({ byCard: mapOf(isString, isRevs), cards: setOf(isString) });

/** Per card, the last read `rev`; the set of cards that have a `card.text-rev` row. */
export const cardRevsFold: FoldDef<CardRevsState> = {
  name: "card-revs",
  version: 2,
  kinds: ["card.text-rev", "card.text-read"],
  init: () => ({ byCard: new Map(), cards: new Set() }),
  step(s, e) {
    const { card, rev } = e.data;
    if (typeof card !== "string") return;
    let of = s.byCard.get(card);
    if (of === undefined) {
      of = { read: undefined };
      s.byCard.set(card, of);
    }
    if (e.kind === "card.text-read") {
      if (typeof rev === "number") of.read = rev;
      return;
    }
    s.cards.add(card);
  },
  encode: (s) => s,
  decode: decodeWith("card-revs", isState),
};
