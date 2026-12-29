import { decodeWith, type FoldDef, isNumber, isString, mapOf } from "../fold-state.parser.ts";

/** The greatest time of a `session.gone-checked` event of each session. */
export const goneChecksFold: FoldDef<Map<string, number>> = {
  name: "gone-checks",
  version: 1,
  kinds: ["session.gone-checked"],
  init: () => new Map(),
  step(checked, e) {
    const session = e.data.session;
    if (typeof session === "string")
      checked.set(session, Math.max(checked.get(session) ?? e.at, e.at));
  },
  encode: (checked) => checked,
  decode: decodeWith("gone-checks", mapOf(isString, isNumber)),
};
