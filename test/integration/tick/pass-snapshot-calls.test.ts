/**
 * The tick pass reads the cards of a connection once: the closed list comes from the stored
 * list that the pass's change query updates, and no step downloads it again.
 * Command: bun test test/integration/tick/pass-snapshot-calls.test.ts
 */
import { expect, test } from "bun:test";
import { LinearId } from "../../../src/core/ids.ts";
import { landedNoVerifier } from "../../../src/tick/landed-stuck.ts";
import { closeParents } from "../../../src/tick/parent-closes.ts";
import { CLOSED_IDS, snapWorld } from "../../helpers/pass-snapshot-world.ts";

const MINUTE = 60_000;

test("one closed-list read serves both steps; a later pass reads no closed list", async () => {
  const s = snapWorld();
  s.w.land("a".repeat(40));
  s.w.clock.advance(31 * MINUTE);
  const closed = [...CLOSED_IDS];

  // Pass 1: no cache. Both steps and a direct read see all 200 closed cards.
  const first = s.pass();
  const direct = await s.trackerOf(first.ctx).cardsInStates(closed);
  expect(direct.ok && direct.value.length).toBe(200);
  for (const project of ["p", "q"]) await closeParents(first.ctx, project);
  const flags: never[] = [];
  for (const project of ["p", "q"]) await landedNoVerifier(first.ctx, project, flags);
  expect(s.closedListReads()).toBe(1);
  expect(s.openListReads()).toBe(1);
  // The parent of two closed children moved to Done.
  expect(s.fake.cards.get(LinearId.parse("P-1"))?.state.name).toBe("Done");

  // Pass 2: a step writes a card. One open list, no closed list, no card read.
  s.w.clock.advance(MINUTE);
  const before = { closed: s.closedListReads(), open: s.openListReads(), cards: s.cardReads() };
  const second = s.pass();
  const tracker = s.trackerOf(second.ctx);
  await tracker.comment(LinearId.parse("O-1"), "note");
  for (const project of ["p", "q"]) await closeParents(second.ctx, project);
  for (const project of ["p", "q"]) await landedNoVerifier(second.ctx, project, flags);
  const again = await tracker.cardsInStates(closed);
  expect(again.ok && again.value.length).toBe(201);
  expect(s.closedListReads() - before.closed).toBe(0);
  expect(s.openListReads() - before.open).toBe(1);
  expect(s.cardReads() - before.cards).toBe(0);

  // A closed card is reopened: the next pass drops it with no closed-list read.
  s.w.clock.advance(MINUTE);
  await s.fake.setState(LinearId.parse("K-10"), "s-todo");
  const mark = s.closedListReads();
  const third = s.pass();
  const list = await s.trackerOf(third.ctx).cardsInStates(closed);
  expect(list.ok && list.value.some((c) => c.id === "K-10")).toBe(false);
  expect(list.ok && list.value.length).toBe(200);
  expect(s.closedListReads() - mark).toBe(0);
});
