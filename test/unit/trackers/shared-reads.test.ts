import { describe, expect, test } from "bun:test";
import type { Connection } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { sharedReads } from "../../../src/trackers/shared-reads.ts";
import type { Tracker, TrackerCard } from "../../../src/trackers/tracker.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";

const CONNECTION: Connection = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
};

const STATES = [
  { id: "s-ready", name: "Todo" },
  { id: "s-prog", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-backlog", name: "Backlog" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-canceled", name: "Canceled", type: "canceled" },
];
const OPEN = ["s-ready", "s-prog", "s-review", "s-backlog"];

/** A fake team and a shared tracker over it, as `devd poll` opens it. */
function rig() {
  const fake = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: fake });
  const shared = sharedReads(factory);
  const open = (): Tracker => shared("c", CONNECTION, "key");
  const requests = (op: string) => fake.calls.filter((c) => c.op === op).length;
  return { fake, open, requests };
}

/** Puts cards in every state, interleaved, so the read order is not the state order. */
function fill(fake: FakeTracker, perState: number): void {
  const names = STATES.map((s) => s.name);
  let n = 1;
  for (let i = 0; i < perState; i++) for (const name of names) fake.put(`A-${n++}`, name);
}

const ids = (cards: readonly TrackerCard[]) => cards.map((c) => c.id);

/** Every non-empty subset of `items`. */
function subsets<T>(items: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let mask = 1; mask < 1 << items.length; mask++)
    out.push(items.filter((_, i) => (mask & (1 << i)) !== 0));
  return out;
}

describe("shared reads: states, projects, milestones", () => {
  test("two states() calls make one request, across two trackers of the connection", async () => {
    const r = rig();
    expect((await r.open().states()).ok).toBe(true);
    expect((await r.open().states()).ok).toBe(true);
    expect(r.requests("states")).toBe(1);
  });

  test("a setState between two states() calls keeps the states answer", async () => {
    const r = rig();
    r.fake.put("A-1", "Todo");
    await r.open().states();
    await r.open().setState(LinearId.parse("A-1"), "s-prog");
    await r.open().states();
    expect(r.requests("states")).toBe(1);
  });

  test("only a milestone write drops the states answer", async () => {
    const r = rig();
    r.fake.put("A-1", "Todo");
    const t = r.open();
    const id = LinearId.parse("A-1");
    const writes: (() => Promise<unknown>)[] = [
      () => t.comment(id, "x"),
      () => t.setPriority(id, "high"),
      () => t.updateCard(id, { description: "d" }),
      () => t.createMilestone("p", "m", 1),
      () => t.addBlocks(id, LinearId.parse("A-2")),
    ];
    for (const write of writes) {
      await t.states();
      await write();
    }
    await t.states();
    // A card write keeps `states`; the one milestone write drops it.
    expect(r.requests("states")).toBe(2);
  });

  test("a failed first read is not kept: the second call sends a request", async () => {
    const r = rig();
    r.fake.failOps.add("states");
    expect((await r.open().states()).ok).toBe(false);
    r.fake.failOps.clear();
    expect((await r.open().states()).ok).toBe(true);
    expect(r.requests("states")).toBe(2);
    await r.open().states();
    expect(r.requests("states")).toBe(2);
  });

  test("openMilestones of two project ids makes 2 requests, of one id twice 1", async () => {
    const two = rig();
    await two.open().openMilestones("p1");
    await two.open().openMilestones("p2");
    expect(two.requests("openMilestones")).toBe(2);
    const one = rig();
    await one.open().openMilestones("p1");
    await one.open().openMilestones("p1");
    expect(one.requests("openMilestones")).toBe(1);
  });

  test("projects() makes one request", async () => {
    const r = rig();
    await r.open().projects();
    await r.open().projects();
    expect(r.requests("projects")).toBe(1);
  });

  test("another connection keeps its own answers", async () => {
    const a = new FakeTracker(STATES);
    const b = new FakeTracker(STATES);
    const shared = sharedReads(fakeFactory({ a, b }).factory);
    await shared("a", CONNECTION, "k").states();
    await shared("b", CONNECTION, "k").states();
    await shared("a", CONNECTION, "k").states();
    expect(a.calls.filter((c) => c.op === "states")).toHaveLength(1);
    expect(b.calls.filter((c) => c.op === "states")).toHaveLength(1);
  });
});

describe("shared reads: cardsInStates", () => {
  test("each subset of the open states equals a direct read, in open-read order, after one request", async () => {
    const r = rig();
    fill(r.fake, 3);
    const direct = new FakeTracker(STATES);
    fill(direct, 3);
    await r.open().states();
    const all = await direct.cardsInStates(OPEN);
    const openOrder = all.ok ? ids(all.value) : [];
    for (const subset of subsets(OPEN)) {
      const got = await r.open().cardsInStates(subset);
      const want = await direct.cardsInStates(subset);
      if (!got.ok || !want.ok) throw new Error("read failed");
      expect(new Set(ids(got.value))).toEqual(new Set(ids(want.value)));
      expect(ids(got.value)).toEqual(openOrder.filter((id) => ids(want.value).includes(id)));
    }
    expect(r.requests("cardsInStates")).toBe(1);
  });

  test("a set with done sends one request, and the same set again (any order) none", async () => {
    const r = rig();
    fill(r.fake, 2);
    await r.open().states();
    await r.open().cardsInStates(OPEN);
    expect(r.requests("cardsInStates")).toBe(1);
    const first = await r.open().cardsInStates(["s-ready", "s-done"]);
    const again = await r.open().cardsInStates(["s-done", "s-ready"]);
    expect(r.requests("cardsInStates")).toBe(2);
    expect(again).toEqual(first);
    await r.open().cardsInStates(["s-canceled"]);
    expect(r.requests("cardsInStates")).toBe(3);
  });

  test("a set with done is shared before the states are read too", async () => {
    const r = rig();
    fill(r.fake, 1);
    await r.open().cardsInStates(["s-done"]);
    await r.open().cardsInStates(["s-done"]);
    expect(r.requests("cardsInStates")).toBe(1);
  });

  test("a write drops a kept set", async () => {
    const r = rig();
    fill(r.fake, 1);
    const t = r.open();
    await t.cardsInStates(["s-done"]);
    await t.setState(LinearId.parse("A-1"), "s-done");
    await t.cardsInStates(["s-done"]);
    expect(r.requests("cardsInStates")).toBe(2);
  });

  test("a set read of more than 250 cards is kept", async () => {
    const r = rig();
    for (let i = 1; i <= 300; i++) r.fake.put(`A-${i}`, "Done");
    await r.open().cardsInStates(["s-done"]);
    const again = await r.open().cardsInStates(["s-done"]);
    expect(again.ok && again.value.length).toBe(300);
    expect(r.requests("cardsInStates")).toBe(1);
  });

  test("after an open read of more than 250 cards each open subset is answered from it", async () => {
    const r = rig();
    for (let i = 1; i <= 300; i++) r.fake.put(`A-${i}`, i % 2 === 0 ? "Todo" : "Backlog");
    await r.open().states();
    const first = await r.open().cardsInStates(["s-ready"]);
    expect(first.ok && first.value.length).toBe(150);
    await r.open().cardsInStates(["s-ready"]);
    const all = await r.open().cardsInStates(OPEN);
    expect(all.ok && all.value.length).toBe(300);
    expect(r.requests("cardsInStates")).toBe(1);
  });

  test("a Done read with updatedSince and an unfiltered Done read send 2 requests", async () => {
    const r = rig();
    r.fake.put("A-1", "Done");
    r.fake.put("A-2", "Done");
    r.fake.updatedAt.set("A-2", 5_000);
    await r.open().states();
    const recent = await r.open().cardsInStates(["s-done"], 1_000);
    expect(recent.ok && ids(recent.value)).toEqual([LinearId.parse("A-2")]);
    const all = await r.open().cardsInStates(["s-done"]);
    expect(all.ok && all.value.length).toBe(2);
    expect(r.requests("cardsInStates")).toBe(2);
    // Each read is kept under its own key.
    await r.open().cardsInStates(["s-done"], 1_000);
    await r.open().cardsInStates(["s-done"]);
    expect(r.requests("cardsInStates")).toBe(2);
  });

  test("a filtered read of open states neither fills nor reads the open read", async () => {
    const r = rig();
    fill(r.fake, 1);
    const t = r.open();
    await t.states();
    await t.cardsInStates(OPEN, 1_000);
    expect(await t.openCard?.(LinearId.parse("A-1"))).toBeUndefined();
    await t.cardsInStates(OPEN);
    expect(r.requests("cardsInStates")).toBe(2);
  });

  test("openCard answers from the open read, and undefined before one", async () => {
    const r = rig();
    fill(r.fake, 1);
    const t = r.open();
    expect(await t.openCard?.(LinearId.parse("A-1"))).toBeUndefined();
    await t.states();
    await t.cardsInStates(OPEN);
    expect((await t.openCard?.(LinearId.parse("A-1")))?.id).toBe(LinearId.parse("A-1"));
    // A-5 is Done: the open read does not hold it.
    expect(await t.openCard?.(LinearId.parse("A-5"))).toBeNull();
    expect(r.requests("card")).toBe(0);
  });
});
