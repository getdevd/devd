/** Three real passes through tickProject: only the card in progress opens a blocker. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { describeCriteriaError, readCriteria } from "../../../src/core/card-criteria.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { recordError, type TickCtx, tickProject } from "../../../src/tick/pass.ts";
import { loose } from "../../helpers/loose.parser.ts";
import { tempDir } from "../../helpers/tmp.ts";

const THREE_PASSES = 3;
const BAD = "## Acceptance criteria\n\n1. the old numbered form that no longer parses\n";
const config: Config = {
  connections: {
    c: {
      kind: "linear",
      workspace: "w",
      team: "A",
      api_key_env: "K",
      states: { ready: "Todo", in_progress: "Doing", in_review: "Checking", done: "Done" },
    },
  },
  projects: { p: { repo: "/r/p", connection: "c" } },
};

test("a Done card and a parked card open no blocker; a card in progress opens one", async () => {
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  store.setCardStage("D-1", "todo", "done", "seed", { connection: "c" });
  store.setCardStage("P-1", "todo", "in_progress", "seed", { connection: "c" });
  store.appendEvent("card.parked", {
    card: "P-1",
    project: "p",
    reason: "wait",
    by: "tl",
    until: null,
  });
  store.setCardStage("W-1", "todo", "in_progress", "seed", { connection: "c" });
  const ctx = loose<TickCtx>({
    config,
    env: {},
    store,
    life: { clock },
    unlocked: <T>(body: () => Promise<T>) => body(),
    lockLost: null,
    failed: false,
    tally: { errors: 0, errorEvents: 0 },
    seams: {},
    escalation: { to: [], afterTicks: 3 },
    version: "test",
  });
  for (let i = 0; i < THREE_PASSES; i++) {
    clock.advance(60_000);
    await tickProject("p", ctx, async (project, c) => {
      for (const card of ["D-1", "P-1", "W-1"]) {
        const read = readCriteria(BAD);
        if (!read.ok) recordError(c, project, card, "row", describeCriteriaError(read.error));
      }
      return [];
    });
  }
  expect(store.listBlockers().map((b) => b.card)).toEqual(["W-1"]);
});
