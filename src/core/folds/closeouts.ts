import {
  type Check,
  decodeWith,
  either,
  type FoldDef,
  isNumber,
  isString,
  isUndefined,
  mapOf,
  record,
} from "../fold-state.parser.ts";

/** The landing and closeout events of one card with one `connection` value. */
export type CloseoutEntry = {
  /** The id of the first landing, closeout or closeout-failed event: the card's order. */
  readonly first: number;
  /** The id and time of the newest landing. */
  landed: { readonly id: number; readonly at: number } | undefined;
  /** The id of the newest closeout. */
  closeout: number | undefined;
};

/** By card, then by `connection` value: a string, or null for a row with no connection. */
export type CloseoutsState = Map<string, Map<string | null, CloseoutEntry>>;

const isLanded = record<{ id: number; at: number }>({ id: isNumber, at: isNumber });
const isEntry: Check<CloseoutEntry> = record<CloseoutEntry>({
  first: isNumber,
  landed: either(isLanded, isUndefined),
  closeout: either(isNumber, isUndefined),
});
const isConnection: Check<string | null> = (v): v is string | null => v === null || isString(v);

/**
 * Per card and connection value, the first landing, closeout or closeout-failed id, the
 * newest landing and the newest closeout. A row whose connection is set but not a string
 * matches no connection and is left out.
 */
export const closeoutsFold: FoldDef<CloseoutsState> = {
  name: "closeouts",
  version: 1,
  kinds: ["card.landed", "card.closeout", "card.closeout-failed"],
  init: () => new Map(),
  step(byCard, e) {
    const { card, connection } = e.data;
    if (typeof card !== "string") return;
    if (connection !== undefined && typeof connection !== "string") return;
    let of = byCard.get(card);
    if (of === undefined) {
      of = new Map();
      byCard.set(card, of);
    }
    const key = connection ?? null;
    let entry = of.get(key);
    if (entry === undefined) {
      entry = { first: e.id, landed: undefined, closeout: undefined };
      of.set(key, entry);
    }
    if (e.kind === "card.landed") entry.landed = { id: e.id, at: e.at };
    else if (e.kind === "card.closeout") entry.closeout = e.id;
  },
  encode: (byCard) => byCard,
  decode: decodeWith("closeouts", mapOf(isString, mapOf(isConnection, isEntry))),
};
