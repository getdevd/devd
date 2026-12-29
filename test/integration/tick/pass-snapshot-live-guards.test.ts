/**
 * A card that changes after the pass's snapshot was taken is read live where the read guards a
 * move to Done or the end of a session; a write of the pass is seen by a later step.
 * Command: bun test test/integration/tick/pass-snapshot-live-guards.test.ts
 */
import { expect, test } from "bun:test";
import { LinearId } from "../../../src/core/ids.ts";
import { closeParents } from "../../../src/tick/parent-closes.ts";
import { CLOSED_IDS, snapWorld } from "../../helpers/pass-snapshot-world.ts";

const MINUTE = 60_000;

/** What the card refresh before an Engineer start sees of the card, through the pass's life deps. */
async function seenAtStart(
  s: ReturnType<typeof snapWorld>,
  pass: ReturnType<typeof s.pass>,
  id: string,
) {
  const tracker = s.trackerOf(pass.ctx);
  const seen: { state: string | null } = { state: null };
  const life = pass.calls.life({
    ...s.w.ctx.life,
    refreshCard: async () => {
      const read = await tracker.card(LinearId.parse(id));
      seen.state = read.ok ? read.value.state.name : null;
      return null;
    },
  });
  const row = s.w.store.getSession(s.w.store.liveSessions()[0]?.session_id ?? s.w.engineer());
  if (row === null) throw new Error("no session row");
  await life.refreshCard?.(row);
  return seen.state;
}

test("the card read before a start is live: a card canceled or reopened after the snapshot is seen", async () => {
  const s = snapWorld();
  const first = s.pass();
  const tracker = s.trackerOf(first.ctx);
  // The snapshot is taken: the lists are read and a card read keeps its copy.
  await tracker.cardsInStates([...CLOSED_IDS]);
  expect((await tracker.card(LinearId.parse("O-2"))).ok).toBe(true);
  expect(await seenAtStart(s, first, "O-2")).toBe("Todo");
  // The tracker changes after that: the start sees it, an ordinary read does not.
  s.w.clock.advance(MINUTE);
  await s.fake.setState(LinearId.parse("O-2"), "s-canceled");
  await s.fake.setState(LinearId.parse("K-5"), "s-todo");
  expect(await seenAtStart(s, first, "O-2")).toBe("Canceled");
  expect(await seenAtStart(s, first, "K-5")).toBe("Todo");
});

test("a parent with a reopened child is not moved to Done", async () => {
  const s = snapWorld();
  s.fake.put("P-2", "In Progress");
  for (const k of ["K-6", "K-7"]) s.fake.put(k, "Done", `card ${k}`, "", { parent: "P-2" });
  for (const k of ["K-6", "K-7"]) s.w.store.setCardStage(`w_${k}`, "todo", "done", "test");
  const pass = s.pass();
  await s.trackerOf(pass.ctx).cardsInStates([...CLOSED_IDS]);
  // A child is reopened after the snapshot; the parent's guard reads it live.
  s.w.clock.advance(MINUTE);
  await s.fake.setState(LinearId.parse("K-7"), "s-progress");
  await closeParents(pass.ctx, "p");
  expect(s.fake.cards.get(LinearId.parse("P-2"))?.state.name).toBe("In Progress");
  // The other parent, whose children stay closed, is moved.
  expect(s.fake.cards.get(LinearId.parse("P-1"))?.state.name).toBe("Done");
});

test("a write of the pass is seen by a later step; a failed change query gives no older list", async () => {
  const s = snapWorld();
  const first = s.pass();
  const tracker = s.trackerOf(first.ctx);
  const open = [...["s-todo", "s-progress", "s-review"]];
  const before = await tracker.cardsInStates(open);
  expect(before.ok && before.value.some((c) => c.id === "O-3")).toBe(true);
  await tracker.setState(LinearId.parse("O-3"), "s-done");
  const afterOpen = await tracker.cardsInStates(open);
  expect(afterOpen.ok && afterOpen.value.some((c) => c.id === "O-3")).toBe(false);
  const closed = await tracker.cardsInStates([...CLOSED_IDS]);
  expect(closed.ok && closed.value.some((c) => c.id === "O-3" && c.state.name === "Done")).toBe(
    true,
  );

  // The next pass: the change query fails. The step gets the failure, not the stored list.
  s.w.clock.advance(MINUTE);
  s.fake.failOps.add("cardsInStates");
  const second = s.pass();
  const failed = await s.trackerOf(second.ctx).cardsInStates([...CLOSED_IDS]);
  expect(failed.ok).toBe(false);
  s.fake.failOps.clear();
  const third = s.pass();
  const ok = await s.trackerOf(third.ctx).cardsInStates([...CLOSED_IDS]);
  expect(ok.ok && ok.value.length).toBe(201);
});

test("a live guard sees a change through the shared reads of the poll", async () => {
  const s = snapWorld({ shared: true });
  const pass = s.pass();
  expect((await s.trackerOf(pass.ctx).card(LinearId.parse("O-2"))).ok).toBe(true);
  expect(await seenAtStart(s, pass, "O-2")).toBe("Todo");
  s.w.clock.advance(MINUTE);
  await s.fake.setState(LinearId.parse("O-2"), "s-canceled");
  expect(await seenAtStart(s, pass, "O-2")).toBe("Canceled");
});

test("a card changed since the last pass is read once in the pass", async () => {
  const s = snapWorld();
  const first = s.pass();
  await s.trackerOf(first.ctx).cardsInStates([...CLOSED_IDS]);
  s.w.clock.advance(MINUTE);
  await s.fake.setState(LinearId.parse("O-5"), "s-progress");
  const second = s.pass();
  const tracker = s.trackerOf(second.ctx);
  const before = s.cardReads();
  expect((await tracker.card(LinearId.parse("O-5"))).ok).toBe(true);
  expect((await tracker.card(LinearId.parse("O-5"))).ok).toBe(true);
  expect(s.cardReads() - before).toBe(1);
  // A write of the pass makes the next read go to the tracker again.
  await tracker.comment(LinearId.parse("O-5"), "note");
  expect((await tracker.card(LinearId.parse("O-5"))).ok).toBe(true);
  expect(s.cardReads() - before).toBe(2);
});

test("a refused move changes nothing; an edit of a closed card reaches the closed list", async () => {
  const s = snapWorld();
  const pass = s.pass();
  const tracker = s.trackerOf(pass.ctx);
  const open = ["s-todo", "s-progress", "s-review"];
  await tracker.cardsInStates(open);
  s.fake.failOps.add("setState");
  const refused = await tracker.setState(LinearId.parse("O-6"), "s-done");
  expect(refused.ok).toBe(false);
  s.fake.failOps.clear();
  const list = await tracker.cardsInStates(open);
  expect(list.ok && list.value.find((c) => c.id === "O-6")?.state.name).toBe("Todo");
  // The open list was read again after the uncertain write, so it shows what the tracker holds.
  const closed = await tracker.cardsInStates([...CLOSED_IDS]);
  expect(closed.ok && closed.value.some((c) => c.id === "O-6")).toBe(false);

  s.w.clock.advance(MINUTE);
  const edited = await tracker.updateCard(LinearId.parse("K-8"), {
    title: "new title",
    description: "d",
  });
  expect(edited.ok).toBe(true);
  const again = await tracker.cardsInStates([...CLOSED_IDS]);
  expect(again.ok && again.value.find((c) => c.id === "K-8")?.title).toBe("new title");
});

test("an edit of a closed card reaches a closed list that is built after the edit", async () => {
  const s = snapWorld();
  const pass = s.pass();
  const tracker = s.trackerOf(pass.ctx);
  // The pass's change query is prepared by a card read; the closed list is not built yet.
  expect((await tracker.card(LinearId.parse("O-7"))).ok).toBe(true);
  s.w.clock.advance(MINUTE);
  const edited = await tracker.updateCard(LinearId.parse("K-9"), {
    title: "later title",
    description: "d",
  });
  expect(edited.ok).toBe(true);
  const closed = await tracker.cardsInStates([...CLOSED_IDS]);
  expect(closed.ok && closed.value.find((c) => c.id === "K-9")?.title).toBe("later title");
});

test("a card read after a write is not read again when the closed list asks the change query", async () => {
  const s = snapWorld();
  const pass = s.pass();
  const tracker = s.trackerOf(pass.ctx);
  expect((await tracker.card(LinearId.parse("O-8"))).ok).toBe(true);
  s.w.clock.advance(MINUTE);
  await tracker.comment(LinearId.parse("O-8"), "note");
  await tracker.updateCard(LinearId.parse("K-11"), { title: "t", description: "d" });
  // The read after the write is the pass's one read of the card.
  expect((await tracker.card(LinearId.parse("O-8"))).ok).toBe(true);
  const before = s.cardReads();
  await tracker.cardsInStates([...CLOSED_IDS]);
  expect((await tracker.card(LinearId.parse("O-8"))).ok).toBe(true);
  expect(s.cardReads() - before).toBe(0);
});

test("a card blocked by a card that was moved shows the move in the next open list", async () => {
  const s = snapWorld();
  s.fake.put("B-1", "Todo", "blocked", "", { blockedByCards: ["O-9"] });
  const pass = s.pass();
  const tracker = s.trackerOf(pass.ctx);
  const open = ["s-todo", "s-progress", "s-review"];
  const before = await tracker.cardsInStates(open);
  expect(before.ok && before.value.find((c) => c.id === "B-1")?.blockedBy[0]?.done).toBe(false);
  await tracker.setState(LinearId.parse("O-9"), "s-done");
  const after = await tracker.cardsInStates(open);
  expect(after.ok && after.value.find((c) => c.id === "B-1")?.blockedBy[0]?.done).toBe(true);
});
