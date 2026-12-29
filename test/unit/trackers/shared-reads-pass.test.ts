import { describe, expect, test } from "bun:test";
import { Config, type Connection } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import * as sharedModule from "../../../src/trackers/shared-reads.ts";
import type { Tracker } from "../../../src/trackers/tracker.ts";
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
  { id: "s-done", name: "Done", type: "completed" },
];
const OPEN = ["s-ready", "s-prog", "s-review"];
const A1 = LinearId.parse("A-1");

function rig() {
  const fake = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: fake });
  const shared = sharedModule.sharedReads(factory);
  const open = (): Tracker => shared("c", CONNECTION, "key");
  const count = (op: string) => fake.calls.filter((c) => c.op === op).length;
  return { fake, open, count };
}

describe("shared reads over a pass", () => {
  test("two callers of one query before the first answers make one request", async () => {
    const r = rig();
    r.fake.put("A-1", "Todo");
    const [a, b] = await Promise.all([r.open().states(), r.open().states()]);
    expect(a.ok && b.ok).toBe(true);
    expect(r.count("states")).toBe(1);
    const [c, d] = await Promise.all([r.open().card(A1), r.open().card(A1)]);
    expect(c.ok && d.ok).toBe(true);
    expect(r.count("card")).toBe(1);
    await r.open().card(A1);
    expect(r.count("card")).toBe(1);
  });

  test("a card move drops lists and card reads, keeps states", async () => {
    const r = rig();
    const t = r.open();
    await t.states();
    expect((await t.cardsInStates(["s-prog"])).ok).toBe(true);
    const before = await t.cardsInStates(["s-prog"]);
    expect(before.ok && before.value.length).toBe(0);
    r.fake.put("A-1", "Todo");
    await t.card(A1);
    await t.setState(A1, "s-prog");
    const after = await t.cardsInStates(["s-prog"]);
    expect(after.ok && after.value.map((c) => c.id)).toEqual([A1]);
    expect(r.count("cardsInStates")).toBe(2);
    const moved = await t.card(A1);
    expect(moved.ok && moved.value.state.id).toBe("s-prog");
    expect(r.count("card")).toBe(2);
    expect(r.count("states")).toBe(1);
  });

  test("a list read that was sent before a move and answers after it is not kept", async () => {
    const r = rig();
    const t = r.open();
    await t.states();
    r.fake.put("A-1", "Todo");
    let release: () => void = () => {};
    r.fake.cardGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const early = t.card(A1);
    await r.fake.waitForCalls("card", 1);
    await t.setState(A1, "s-prog");
    r.fake.cardGate = null;
    release();
    await early;
    const late = await t.card(A1);
    expect(late.ok && late.value.state.id).toBe("s-prog");
    expect(r.count("card")).toBe(2);
  });

  test("open milestones follow a move to a closed state and back", async () => {
    const r = rig();
    const t = r.open();
    r.fake.put("A-1", "Todo", "t", "", { milestone: "M1", milestoneOrder: 1, projectId: "p" });
    r.fake.put("A-2", "Todo", "t", "", { milestone: "M1", milestoneOrder: 1, projectId: "p" });
    const names = async () => {
      const res = await t.openMilestones("p");
      return res.ok ? res.value.map((m) => m.name) : null;
    };
    expect(await names()).toEqual(["M1"]);
    await t.setState(A1, "s-prog");
    expect(await names()).toEqual(["M1"]);
    await t.setState(A1, "s-done");
    await t.setState(LinearId.parse("A-2"), "s-done");
    expect(await names()).toEqual([]);
    await t.setState(A1, "s-ready");
    expect(await names()).toEqual(["M1"]);
    expect(r.count("openMilestones")).toBe(4);
  });

  test("the first reads of two connections start before either answers", async () => {
    // A base without the warm-up fails here, by assertion.
    expect(sharedModule.warmConnections).toBeDefined();
    const one = new FakeTracker(STATES);
    const two = new FakeTracker(STATES);
    const { factory } = fakeFactory({ c1: one, c2: two });
    const shared = sharedModule.sharedReads(factory);
    const config = Config.parse({
      connections: { c1: CONNECTION, c2: CONNECTION },
      projects: {
        p1: { connection: "c1", repo: "/r" },
        p2: { connection: "c2", repo: "/r" },
        p3: { connection: "c1", repo: "/r" },
      },
    });
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const warm = (async () => {
      await gate;
      await sharedModule.warmConnections(config, { K: "key" }, shared);
    })();
    release();
    await Promise.all([one.waitForCalls("states", 1), two.waitForCalls("states", 1)]);
    await warm;
    expect(one.calls.filter((c) => c.op === "states").length).toBe(1);
    expect(two.calls.filter((c) => c.op === "states").length).toBe(1);
    const open = one.calls.filter((c) => c.op === "cardsInStates");
    expect(open.length).toBe(1);
    expect(open[0]).toMatchObject({ stateIds: OPEN });
  });
});
