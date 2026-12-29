import {
  decodeWith,
  type FoldDef,
  isNumber,
  isString,
  mapOf,
  record,
} from "../fold-state.parser.ts";

export type SessionExitsState = {
  /** By session, the time of its last `session.exit` row: its `at` field, else the row time. */
  readonly timeBySession: Map<string, number>;
  /** By `name`, the greatest id of its `session.exit` rows. */
  readonly idByName: Map<string, number>;
};

const isState = record<SessionExitsState>({
  timeBySession: mapOf(isString, isNumber),
  idByName: mapOf(isString, isNumber),
});

export const sessionExitsFold: FoldDef<SessionExitsState> = {
  name: "session-exits",
  version: 1,
  kinds: ["session.exit"],
  init: () => ({ timeBySession: new Map(), idByName: new Map() }),
  step(s, e) {
    const { session, name, at } = e.data;
    if (typeof session === "string")
      s.timeBySession.set(session, typeof at === "number" ? at : e.at);
    if (typeof name === "string")
      s.idByName.set(name, Math.max(s.idByName.get(name) ?? e.id, e.id));
  },
  encode: (s) => s,
  decode: decodeWith("session-exits", isState),
};
