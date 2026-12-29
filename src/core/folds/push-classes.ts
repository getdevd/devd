import { decodeWith, type FoldDef, isAny, isNumber, mapOf } from "../fold-state.parser.ts";

/** The stored push class of each message: the class of its last `owner.push-class` event. */
export const pushClassesFold: FoldDef<Map<number, unknown>> = {
  name: "push-classes",
  version: 1,
  kinds: ["owner.push-class"],
  init: () => new Map(),
  step(classes, e) {
    if (typeof e.data.message === "number") classes.set(e.data.message, e.data.class);
  },
  encode: (classes) => classes,
  decode: decodeWith("push-classes", mapOf(isNumber, isAny)),
};
