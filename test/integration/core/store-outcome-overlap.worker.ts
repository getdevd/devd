/**
 * A thread that records worker outcomes through its own store connection.
 * Messages in: {open: <db path>} then {call: <OutcomeRequest>}. Each call answers with
 * {ok: <result>} or {error: <text>}.
 */

import { type OutcomeRequest, Store } from "../../../src/core/store.ts";
import { realClock } from "../../helpers/race.ts";

declare const self: Worker;
let store: Store | null = null;

self.onmessage = (e: MessageEvent<{ open?: string; call?: OutcomeRequest }>) => {
  if (e.data.open !== undefined) {
    const res = Store.open(e.data.open, realClock);
    if (!res.ok) throw new Error(res.error.kind);
    store = res.value;
    postMessage({ ok: "open" });
    return;
  }
  try {
    if (store === null || e.data.call === undefined) throw new Error("not open");
    postMessage({ ok: store.recordOutcome(e.data.call) });
  } catch (err) {
    postMessage({ error: String(err) });
  }
};
