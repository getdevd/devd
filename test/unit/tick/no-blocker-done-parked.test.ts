/** A Done card and a parked card open no card-error blocker; a card in progress does. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { observeCardFailure } from "../../../src/tick/pass.ts";
import { tempDir } from "../../helpers/tmp.ts";

function world() {
  const opened = Store.open(join(tempDir(), "d.db"), new FakeClock(1_800_000_000_000));
  if (!opened.ok) throw new Error("store");
  return opened.value;
}

const THREE_PASSES = 3;

function failPasses(store: Store, card: string): void {
  for (let i = 0; i < THREE_PASSES; i++) {
    store.beginPass("p");
    observeCardFailure(store, "p", card, "row", "criteria do not parse");
    store.endPass("p");
  }
}

describe("failed passes of a card that no one works on", () => {
  test("a Done card opens no blocker", () => {
    const store = world();
    store.setCardStage("D-1", "todo", "done", "seed", { connection: "c" });
    failPasses(store, "D-1");
    expect(store.listBlockers()).toEqual([]);
  });

  test("a parked card opens no blocker", () => {
    const store = world();
    store.appendEvent("card.parked", {
      card: "P-1",
      project: "p",
      reason: "wait",
      by: "tl",
      until: null,
    });
    failPasses(store, "P-1");
    expect(store.listBlockers()).toEqual([]);
  });

  test("a card in progress opens one blocker", () => {
    const store = world();
    store.setCardStage("W-1", "todo", "in_progress", "seed", { connection: "c" });
    failPasses(store, "W-1");
    expect(store.listBlockers().map((b) => b.card)).toEqual(["W-1"]);
  });
});
