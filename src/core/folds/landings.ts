import {
  decodeWith,
  type FoldDef,
  isNumber,
  isString,
  mapOf,
  record,
} from "../fold-state.parser.ts";

/** The newest landing and finish id of each card of one connection. */
export type ConnectionLandings = {
  /** By card, in the order of each card's first landing. */
  readonly landed: Map<string, number>;
  readonly finished: Map<string, number>;
};

const isIds = mapOf(isString, isNumber);
const isLandings = record<ConnectionLandings>({
  landed: isIds,
  finished: isIds,
});

/** The newest `card.landed` and `card.finished` id by connection and card. */
export const landingsFold: FoldDef<Map<string, ConnectionLandings>> = {
  name: "landings",
  version: 1,
  kinds: ["card.landed", "card.finished"],
  init: () => new Map(),
  step(byConnection, e) {
    const { card, connection } = e.data;
    if (typeof card !== "string" || typeof connection !== "string") return;
    let of = byConnection.get(connection);
    if (of === undefined) {
      of = { landed: new Map(), finished: new Map() };
      byConnection.set(connection, of);
    }
    (e.kind === "card.landed" ? of.landed : of.finished).set(card, e.id);
  },
  encode: (byConnection) => byConnection,
  decode: decodeWith("landings", mapOf(isString, isLandings)),
};
