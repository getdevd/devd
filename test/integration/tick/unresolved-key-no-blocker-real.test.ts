/** Three real passes through tickProject: an unresolved key opens no blocker; a normal key does. */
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
const BAD = "## Acceptance criteria\n\n1. [unit] x\n";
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

test("an unresolved key opens no blocker; the same text on a normal key does", async () => {
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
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
      for (const card of ["unresolved_AGX-2", "lower-workspace_AGX-2"]) {
        const read = readCriteria(BAD);
        if (!read.ok) recordError(c, project, card, "card", describeCriteriaError(read.error));
      }
      return [];
    });
  }
  const rows = store.listBlockers();
  expect(rows.map((b) => b.card)).toEqual(["lower-workspace_AGX-2"]);
  expect(rows[0]?.cause).toBe("card-error.card");
});
