/** The ready-low disposition of a parked card names the setter role; only an owner park reads as owner hold. */
import { expect, test } from "bun:test";
import { wakeReadyLow } from "../../../src/tick/tl-wake.ts";
import { GROOMED, world } from "../../helpers/tl-wake-world.ts";

test("a park of an operator reads 'parked by operator', a park of the owner reads 'owner hold'", async () => {
  const w = world();
  w.fake.put("A-1", "Backlog", "a", GROOMED);
  w.fake.put("B-1", "Backlog", "b", GROOMED);
  w.store.appendEvent("card.parked", {
    card: "A-1",
    project: "p",
    reason: "missing Repo line",
    by: "operator",
    role: "operator",
    until: null,
  });
  w.store.appendEvent("card.parked", {
    card: "B-1",
    project: "p",
    reason: "hold",
    by: "operator",
    role: "owner",
    until: null,
  });
  w.store.appendEvent("card.parked", {
    card: "C-1",
    project: "p",
    reason: "old",
    by: "tl",
    until: null,
  });
  w.fake.put("C-1", "Backlog", "c", GROOMED);
  await wakeReadyLow(w.ctx, "p");
  const last = w.store.eventsWithKey("readylow.disposition", "readylow-disposition:p").at(-1);
  const seen = JSON.stringify(last?.data);
  expect(seen).toContain("parked by operator: missing Repo line");
  expect(seen).toContain("owner hold: hold");
  expect(seen).toContain("parked by unknown: old");
  expect(seen).not.toContain("owner hold: parked");
});
