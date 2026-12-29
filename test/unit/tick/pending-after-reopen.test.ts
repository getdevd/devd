import { describe, expect, test } from "bun:test";
import { pendingCards } from "../../../src/tick/done.ts";
import { C1, C2, world } from "../../helpers/verify-landed-world.ts";

function card(events: ("finished" | "reopened" | "landed")[]) {
  const w = world();
  w.land(C1);
  for (const e of events) {
    if (e === "landed") w.land(C2);
    else if (e === "finished")
      w.store.appendEvent("card.finished", { card: "A-1", connection: "c", commit: C1 });
    else w.store.reopenVerification("A-1", "again", "tl");
  }
  return pendingCards(w.ctx, "c").includes("A-1");
}

describe("pending cards after a verify reopen", () => {
  test("a landing, a later finish and a later reopen is pending", () => {
    expect(card(["finished", "reopened"])).toBe(true);
  });
  test("the same card without the reopen is not pending", () => {
    expect(card(["finished"])).toBe(false);
  });
  test("a reopen older than the finish is not pending", () => {
    expect(card(["reopened", "finished"])).toBe(false);
  });
  test("a landing newer than the reopen is pending as before", () => {
    expect(card(["finished", "reopened", "landed"])).toBe(true);
  });
  test("a finished card is pending again when a reopen voids its stored PASS", async () => {
    const w = world(C1, null);
    w.engineer();
    w.land(C1);
    w.report(C1, "FAIL");
    w.store.appendEvent("card.finished", { card: "A-1", connection: "c", commit: C1 });
    w.clock.advance(1000);
    w.store.reopenVerification("A-1", "again", "tl");
    await w.run();
    const after = w.store
      .cardEventsOfKind("A-1", "verify.started", "verify.waits")
      .filter((e) => e.id > (w.store.cardEventsOfKind("A-1", "verify.reopened").at(-1)?.id ?? 0));
    expect(after.length).toBeGreaterThan(0);
  });
});
