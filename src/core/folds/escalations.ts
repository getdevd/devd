import {
  decodeWith,
  type FoldDef,
  isNumber,
  isString,
  mapOf,
  record,
  setOf,
} from "../fold-state.parser.ts";

export type EscalationsState = {
  /** Ask id to the id of the ask it was escalated from. */
  readonly parentOf: Map<number, number>;
  /** `message:level` of each escalation. */
  readonly escalatedTo: Set<string>;
};

const isState = record<EscalationsState>({
  parentOf: mapOf(isNumber, isNumber),
  escalatedTo: setOf(isString),
});

/** The ask to message map and the escalated `message:level` set of `ask.escalated`. */
export const escalationsFold: FoldDef<EscalationsState> = {
  name: "escalations",
  version: 1,
  kinds: ["ask.escalated"],
  init: () => ({ parentOf: new Map(), escalatedTo: new Set() }),
  step(s, e) {
    s.escalatedTo.add(`${e.data.message}:${e.data.level}`);
    if (typeof e.data.message === "number" && typeof e.data.ask === "number")
      s.parentOf.set(e.data.ask, e.data.message);
  },
  encode: (s) => s,
  decode: decodeWith("escalations", isState),
};
