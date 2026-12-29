/**
 * A landed card whose criteria cannot be read is noted once for its tracker update time, and
 * again only when that time changes.
 * Command: bun test test/unit/tick/unreadable-criteria-once.test.ts
 */
import { expect, spyOn, test } from "bun:test";
import { LinearId } from "../../../src/core/ids.ts";
import { C1, world } from "../../helpers/verify-landed-world.ts";

const BAD =
  "## Acceptance criteria\n\nC1 | kind: unit | assert: A.\n**2.** [post-deploy] Staging.\n";

test("unreadable criteria are noted in one pass and again after the card changes", async () => {
  const w = world(C1, null);
  w.store.saveCardText({
    card_id: LinearId.parse("A-1"),
    connection: "c",
    title: "T",
    description: BAD,
    saved_at: 2,
  });
  w.engineer();
  w.land(C1);
  const cached = (updatedAt: number) =>
    w.store.putTickCachedCard(
      "c",
      "A-1",
      JSON.stringify({ id: "A-1", updatedAt }),
      updatedAt,
      w.clock.now(),
    );
  const notes = () =>
    w.store
      .eventsOfKind("tick.deferral")
      .filter((e) => String(e.data.error ?? "").startsWith("the card's criteria cannot be read"))
      .length +
    w.store
      .eventsOfKind("tick.error")
      .filter((e) => String(e.data.error ?? "").startsWith("the card's criteria cannot be read"))
      .length;
  // The reads of the card's criteria: what a pass does for a card it holds.
  const reads = spyOn(w.store, "criteriaOf");
  const pass = async () => {
    w.store.beginPass("p");
    await w.run();
    w.store.endPass("p");
  };

  cached(100);
  await pass();
  expect(notes()).toBe(1);
  expect(reads.mock.calls.length).toBeGreaterThan(0);
  // The card did not change: the next passes read nothing and write nothing.
  reads.mockClear();
  await pass();
  await pass();
  expect(reads.mock.calls.length).toBe(0);
  expect(notes()).toBe(1);

  // The card changed: it is read again, and once.
  cached(200);
  await pass();
  expect(reads.mock.calls.length).toBeGreaterThan(0);
  expect(notes()).toBe(2);
  reads.mockClear();
  await pass();
  expect(reads.mock.calls.length).toBe(0);
  expect(notes()).toBe(2);
});
