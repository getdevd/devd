/** A card that devd holds as Done never opens a stall blocker, also when its ticket is still open. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { observeIdleCards } from "../../../src/tick/blocker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;

function open() {
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  return { clock, store: opened.value };
}

describe("a card that devd holds as finished opens no stall blocker", () => {
  for (const stage of ["done", "canceled"]) {
    test(`${stage}: 5 passes, 61 minutes apart, leave no blocker`, async () => {
      const { clock, store } = open();
      store.setCardStage("A-1", "todo", stage === "done" ? "done" : "canceled", "test");
      for (let i = 0; i < 5; i++) {
        store.beginPass("p");
        await observeIdleCards({ store }, "p", ["A-1"], new Set());
        store.endPass("p");
        expect(store.listBlockers()).toHaveLength(0);
        clock.advance(61 * MIN);
      }
      expect(store.eventsOfKind("blocker.opened")).toHaveLength(0);
    });
  }

  test("a card in progress still opens one after 61 minutes", async () => {
    const { clock, store } = open();
    store.setCardStage("A-2", "todo", "in_progress", "test");
    for (let i = 0; i < 2; i++) {
      store.beginPass("p");
      await observeIdleCards({ store }, "p", ["A-2"], new Set());
      store.endPass("p");
      clock.advance(61 * MIN);
    }
    expect(store.listBlockers().map((b) => b.card)).toEqual(["A-2"]);
  });
});
