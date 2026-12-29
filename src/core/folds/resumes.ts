import {
  decodeWith,
  type FoldDef,
  isNumber,
  isString,
  mapOf,
  record,
  setOf,
} from "../fold-state.parser.ts";

/** The id and time of an event. */
type EventMark = { readonly id: number; readonly at: number };

export type ResumesState = {
  /** The newest `session.resume` of each session. */
  readonly resumeBySession: Map<string, EventMark>;
  /** The numeric `ask` of each `ask.sent` row. */
  readonly notedAsks: Set<number>;
};

const isMark = record<EventMark>({ id: isNumber, at: isNumber });
const isState = record<ResumesState>({
  resumeBySession: mapOf(isString, isMark),
  notedAsks: setOf(isNumber),
});

/** The newest resume by session and the set of noted asks. */
export const resumesFold: FoldDef<ResumesState> = {
  name: "resumes",
  version: 1,
  kinds: ["session.resume", "ask.sent"],
  init: () => ({ resumeBySession: new Map(), notedAsks: new Set() }),
  step(s, e) {
    if (e.kind === "session.resume") {
      if (typeof e.data.session === "string")
        s.resumeBySession.set(e.data.session, { id: e.id, at: e.at });
    } else if (typeof e.data.ask === "number") s.notedAsks.add(e.data.ask);
  },
  encode: (s) => s,
  decode: decodeWith("resumes", isState),
};
