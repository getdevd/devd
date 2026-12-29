/** Real tick passes on a store file: a parked landed card opens no verifier-stuck blocker; after the park, it does. */
import { expect, test } from "bun:test";
import { recordVerifyStarted } from "../../../src/flow/rounds.ts";
import { recordUnpark } from "../../../src/tick/park.ts";
import { tickProject } from "../../../src/tick/pass.ts";
import { verifyLanded } from "../../../src/tick/verify-landed.ts";
import { C1, NOW, world } from "../../helpers/verify-landed-world.ts";

const SEC = 1000;

test("a parked card gets no blocker; once unparked the next pass opens one", async () => {
  const w = world();
  w.store.setCardStage("A-1", "todo", "in_progress", "seed", { connection: "c" });
  w.engineer();
  w.land(C1);
  const s = w.verifierAt(NOW);
  recordVerifyStarted(w.store, "A-1", s, { commit: C1, seq: 1 });
  w.store.appendEvent("card.parked", {
    card: "A-1",
    project: "p",
    reason: "wait",
    by: "tl",
    until: null,
  });
  const pass = async () => {
    w.clock.advance(60 * SEC);
    await tickProject("p", w.ctx, async (project, ctx) => {
      // The resume seam records its act, as the real one does.
      await verifyLanded(ctx, project, async (_p, row) => {
        ctx.store.appendEvent("tick.act", {
          key: row.key,
          card: row.card,
          session: null,
          action: "resume",
        });
      });
      return [];
    });
  };
  const rows = () => w.store.listBlockers().filter((b) => b.card === "A-1");
  // Three ends of the verifier, each seen by a pass.
  for (let i = 0; i < 3; i++) {
    if (i > 0) expect(w.store.markSessionResumed(s)).toBe(true);
    w.clock.advance(10 * SEC);
    w.store.recordSessionExit(s, null);
    await pass();
  }
  expect(rows()).toHaveLength(0);
  recordUnpark(w.store, "A-1", "p", "tl");
  await pass();
  expect(rows()).toHaveLength(1);
  expect(rows()[0]?.cause).toBe("verifier-stuck");
});
