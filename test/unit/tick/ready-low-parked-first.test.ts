/**
 * The ready-low wake checks a card's park before it reads the card, so 30 parked cards at the head
 * of the backlog cost no read of the pass quota.
 */
import { expect, test } from "bun:test";
import { wakeReadyLow } from "../../../src/tick/tl-wake.ts";
import { GROOMED, M1, world } from "../../helpers/tl-wake-world.ts";

test("the ready-low message names the unparked cards after 30 parked ones, with 2 card reads", async () => {
  const w = world();
  const machine = w.config.machines?.w1;
  if (machine !== undefined) machine.slots = 3;
  w.engineer("A-900", "running");
  const parked = Array.from({ length: 30 }, (_, i) => `A-${100 + i}`);
  for (const id of parked) {
    w.fake.put(id, "Backlog", id, GROOMED, M1);
    w.store.appendEvent("card.parked", {
      card: id,
      project: "p",
      reason: "x",
      by: "tl",
      until: null,
    });
  }
  for (const id of ["A-200", "A-201"]) w.fake.put(id, "Backlog", id, GROOMED, M1);
  const before = w.fake.calls.filter((c) => c.op === "card").length;
  await wakeReadyLow(w.ctx, "p");
  const reads = w.fake.calls.filter((c) => c.op === "card").length - before;
  expect(w.told).toHaveLength(1);
  const text = w.told[0]?.text ?? "";
  expect(text).toContain("A-200");
  expect(text).toContain("A-201");
  for (const id of parked) expect(text).not.toContain(id);
  expect(reads).toBeLessThanOrEqual(2);
});
