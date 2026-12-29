/**
 * A thread with its own store connection that claims answerer batches.
 * Messages in: {open: <db path>, flag: <SharedArrayBuffer>} then {claim: [...]}: the
 * thread waits until flag[0] is 1, then answers with {ok: <ids or null>} or {error}.
 */
import { Store } from "../../../src/core/store.ts";
import { realClock } from "../../helpers/race.ts";

declare const self: Worker;
let store: Store | null = null;
let flag: Int32Array | null = null;

type In = {
  open?: string;
  flag?: SharedArrayBuffer;
  claim?: { recipient: string; ids: number[]; day: string; cap: number };
};

self.onmessage = (e: MessageEvent<In>) => {
  if (e.data.open !== undefined && e.data.flag !== undefined) {
    const res = Store.open(e.data.open, realClock);
    if (!res.ok) throw new Error(res.error.kind);
    store = res.value;
    flag = new Int32Array(e.data.flag);
    postMessage({ ok: "open" });
    return;
  }
  try {
    const c = e.data.claim;
    if (store === null || flag === null || c === undefined) throw new Error("not open");
    // Sleep on the flag until the parent sets and notifies it, up to a deadline.
    const deadline = realClock.now() + 10_000;
    while (Atomics.load(flag, 0) !== 1) {
      if (realClock.now() > deadline) throw new Error("the start flag never came");
      Atomics.wait(flag, 0, 0, 100);
    }
    postMessage({ ok: store.claimAnswerBatch(c.recipient, c.ids, c.day, c.cap) });
  } catch (err) {
    postMessage({ error: String(err) });
  }
};
