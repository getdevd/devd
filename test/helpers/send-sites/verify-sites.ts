/** The send sites of the landed-card check: a round cap, a parked failure, a session told that its machine is free. */

import { deferredWake } from "../../../src/tick/deferred-wake.ts";
import { recordPark } from "../../../src/tick/park.ts";
import { verifyLanded } from "../../../src/tick/verify-landed.ts";
import { C1, C2, C3, world } from "../verify-landed-world.ts";
import type { Ran, Row, Site } from "./kit.ts";
import { storeTell } from "./tick-kit.ts";

const row = (kind: string): Row[] => [{ kind, to: "tl:p", state: "pending" }];

/** The landed-card world, with a `tell` that stores the notice as the command does. */
function landed() {
  const w = world();
  Object.assign(w.ctx, { tell: storeTell(w.store) });
  return w;
}

const noResume = async (): Promise<void> => {};

export const VERIFY_SITES: Site[] = [
  {
    id: "tick/verify-landed.ts:afterFail:pmv-round-cap",
    rows: row("pmv-round-cap"),
    run: async (): Promise<Ran> => {
      const w = landed();
      w.engineer();
      for (const commit of [C1, C2, C3]) {
        w.land(commit);
        w.report(commit, "FAIL");
      }
      const after = w.store.maxMessageId();
      await verifyLanded(w.ctx, "p", noResume);
      return { store: w.store, after };
    },
  },
  {
    id: "tick/verify-landed.ts:tellParkedFail:pmv-parked-fail",
    rows: row("pmv-parked-fail"),
    run: async (): Promise<Ran> => {
      const w = landed();
      w.store.recordSessionExit(w.engineer(), null);
      w.land(C1);
      w.report(C1, "FAIL");
      recordPark(w.store, {
        card: "A-1",
        project: "p",
        reason: "ops",
        by: "operator",
        until: null,
      });
      const after = w.store.maxMessageId();
      await verifyLanded(w.ctx, "p", noResume);
      return { store: w.store, after };
    },
  },
  {
    id: "tick/deferred-wake.ts:deferredWake:wait-ended",
    rows: [{ kind: "wait-ended", to: "eng:A-1", state: "pending" }],
    run: async (): Promise<Ran> => {
      const w = landed();
      const session = w.engineer();
      w.store.appendEvent("job.deferred", {
        key: "verify:A-1",
        job: "verify",
        card: "A-1",
        machine: "hq",
        reason: "disk",
        session,
      });
      const after = w.store.maxMessageId();
      deferredWake(w.ctx);
      return { store: w.store, after };
    },
  },
];
