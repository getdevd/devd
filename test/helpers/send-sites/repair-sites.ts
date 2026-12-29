/** The send sites of the repair step of a red main: the EM ask and the tell to an Engineer. */
import { FakeClock } from "../../../src/core/clock.ts";
import { REPAIR_EVENT } from "../../../src/core/repair-records.ts";
import { openIncident } from "../../../src/tick/base-red.ts";
import { redMainRepair } from "../../../src/tick/red-main-repair.ts";
import { addSession, NOW, type Site } from "./kit.ts";
import { fileStore, ranOn, tickCtx } from "./tick-kit.ts";

const REPO = "git@example.invalid:o/app.git";
const COMMIT = "a".repeat(40);

export const REPAIR_SITES: readonly Site[] = [
  {
    id: "tick/red-main-repair.ts:noteUnplaced:session-tell",
    rows: [{ kind: "session-tell", to: "em", state: "pending" }],
    run: () => {
      const clock = new FakeClock(NOW);
      const store = fileStore(clock);
      openIncident(store, REPO, COMMIT, "test/a.test.ts", "", "");
      const ctx = tickCtx(store, clock);
      return ranOn(store, () => redMainRepair(ctx, { repos: async () => [] }));
    },
  },
  {
    id: "tick/red-main-repair.ts:tellEngineer:session-tell",
    rows: [{ kind: "session-tell", to: "eng:C-1", state: "pending" }],
    run: () => {
      const clock = new FakeClock(NOW);
      const store = fileStore(clock);
      // An open repair card with a running Engineer, and no open incident: main is green again.
      store.appendEvent(REPAIR_EVENT, {
        project: "p",
        repo: REPO,
        card: "C-1",
        checks: "test/a.test.ts",
        commit: COMMIT,
      });
      addSession(store, { n: 1, name: "eng:C-1", card_id: "C-1" });
      const ctx = tickCtx(store, clock);
      return ranOn(store, () => redMainRepair(ctx, { repos: async () => [] }));
    },
  },
];
