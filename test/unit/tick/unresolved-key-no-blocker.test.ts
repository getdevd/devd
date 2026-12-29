/** A card with an `unresolved_` key opens no card-error blocker; a todo card does. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { observeCardFailure } from "../../../src/tick/pass.ts";
import { tempDir } from "../../helpers/tmp.ts";

const THREE_PASSES = 3;

function failPasses(store: Store, card: string): void {
  for (let i = 0; i < THREE_PASSES; i++) {
    store.beginPass("p");
    observeCardFailure(store, "p", card, "row", "criteria do not parse");
    store.endPass("p");
  }
}

test("an unresolved key opens no blocker; a todo card opens one", () => {
  const opened = Store.open(join(tempDir(), "d.db"), new FakeClock(1_800_000_000_000));
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  failPasses(store, "unresolved_AGX-1");
  expect(store.listBlockers().filter((b) => b.card === "unresolved_AGX-1")).toEqual([]);
  failPasses(store, "lower-workspace_AGX-1");
  expect(store.listBlockers().filter((b) => b.card === "lower-workspace_AGX-1")).toHaveLength(1);
});
