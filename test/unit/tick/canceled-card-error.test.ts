/** A Canceled card counts no card failure; a card in any other state counts as before. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { FAILURE_PASSES } from "../../../src/tick/blocker.ts";
import { observeCardFailure } from "../../../src/tick/pass.ts";
import { tempDir } from "../../helpers/tmp.ts";

function setup(state: string) {
  const opened = Store.open(join(tempDir(), "d.db"), new FakeClock(1_800_000_000_000));
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const put = (name: string) =>
    store.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse("A-1"),
      title: "t",
      state_id: name,
      state_name: name,
      url: "u",
      refreshed_at: 1,
    });
  put(state);
  return { store, put };
}

const pass = (store: Store) => {
  store.beginPass("p");
  observeCardFailure(store, "p", "A-1", "criteria", "bad tag");
  store.endPass("p");
};

describe("observeCardFailure by tracker state", () => {
  test("a Canceled card opens no blocker and stores no count", () => {
    const { store } = setup("Canceled");
    for (let i = 0; i < FAILURE_PASSES + 1; i++) pass(store);
    expect(store.listBlockers()).toEqual([]);
    expect(store.cardFailureStreak("A-1", "criteria")).toBe(0);
  });

  test.each(["Todo", "In Progress", "In Review"])(
    "a %s card opens the blocker at the third pass",
    (s) => {
      const { store } = setup(s);
      for (let i = 0; i < FAILURE_PASSES; i++) pass(store);
      expect(store.listBlockers().map((b) => b.cause)).toEqual(["card-error.criteria"]);
    },
  );

  test("a card back from Canceled to Todo starts a count at one", () => {
    const { store, put } = setup("Canceled");
    pass(store);
    pass(store);
    put("Todo");
    pass(store);
    expect(store.cardFailureStreak("A-1", "criteria")).toBe(1);
    expect(store.listBlockers()).toEqual([]);
  });
});
