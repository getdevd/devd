/** A parked card whose verifier ended three times with no verdict opens no verifier-stuck blocker. */
import { expect, test } from "bun:test";
import { recordVerifyStarted } from "../../../src/flow/rounds.ts";
import { C1, NOW, world } from "../../helpers/verify-landed-world.ts";

const SEC = 1000;

/** A landed card whose one verifier session has ended 3 times with no verdict. */
async function threeEnds(parked: boolean) {
  const w = world();
  w.engineer();
  w.land(C1);
  const s = w.verifierAt(NOW);
  recordVerifyStarted(w.store, "A-1", s, { commit: C1, seq: 1 });
  if (parked)
    w.store.appendEvent("card.parked", {
      card: "A-1",
      project: "p",
      reason: "wait",
      by: "tl",
      until: null,
    });
  for (let i = 0; i < 3; i++) {
    w.clock.advance(SEC);
    if (i > 0) expect(w.store.markSessionResumed(s)).toBe(true);
    w.clock.advance(10 * SEC);
    w.store.recordSessionExit(s, null);
    await w.run();
  }
  return w;
}

test("a parked card opens no blocker and writes no verify.stuck event", async () => {
  const w = await threeEnds(true);
  expect(w.store.listBlockers().filter((b) => b.card === "A-1")).toHaveLength(0);
  expect(w.store.eventsOfKind("verify.stuck")).toHaveLength(0);
});

test("the same card, not parked, opens one blocker", async () => {
  const w = await threeEnds(false);
  expect(w.store.listBlockers().filter((b) => b.card === "A-1")).toHaveLength(1);
  expect(w.store.eventsOfKind("verify.stuck")).toHaveLength(1);
});
