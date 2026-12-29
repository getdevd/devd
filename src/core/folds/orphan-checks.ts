import { decodeWith, type FoldDef, isNumber, isString, mapOf } from "../fold-state.parser.ts";

/** The time of the last `tick.orphan-check` of each machine. */
export const orphanChecksFold: FoldDef<Map<string, number>> = {
  name: "orphan-checks",
  version: 1,
  kinds: ["tick.orphan-check"],
  init: () => new Map(),
  step(last, e) {
    if (typeof e.data.machine === "string") last.set(e.data.machine, e.at);
  },
  encode: (last) => last,
  decode: decodeWith("orphan-checks", mapOf(isString, isNumber)),
};
