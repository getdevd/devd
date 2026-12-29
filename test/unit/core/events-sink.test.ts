import { describe, expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";

/** The modules are loaded inside the test, so a base without them fails by assertion. */
async function modules() {
  const events = await import("../../../src/core/events.ts").catch(() => null);
  const hq = await import("../../../src/cli/hq-events.ts").catch(() => null);
  expect(events?.localSink).toBeDefined();
  expect(hq?.hqEventSink).toBeDefined();
  if (events === null || hq === null) throw new Error("no event sink");
  return { events, hq, helpers: await import("../../helpers/hq-world.ts") };
}

describe("the local sink", () => {
  test("stores the event, and passes on what appendEvent throws", async () => {
    const { events } = await modules();
    const opened = Store.open(":memory:", new FakeClock(5));
    if (!opened.ok) throw new Error("no store");
    const sink = events.localSink(opened.value);
    await sink.append("review.call", { card: "A-1" });
    expect(opened.value.eventsOfKind("review.call")).toHaveLength(1);
    expect(() => sink.append("Bad Kind", {})).toThrow();
  });
});

describe("the HQ sink", () => {
  async function setup() {
    const m = await modules();
    const world = new m.helpers.HqWorld(new FakeClock(1));
    const warnings: string[] = [];
    const sink = m.hq.hqEventSink(m.helpers.workerCall(world), world.clock, (l) =>
      warnings.push(l),
    );
    return { world, sink, warnings, ...m };
  }

  test("an event lands on HQ with its data", async () => {
    const t = await setup();
    await t.sink.append("review.call", { card: "A-1", outcome: "FAIL" });
    expect(t.world.store((s) => s.eventsOfKind("review.call")).map((e) => e.data)).toEqual([
      { card: "A-1", outcome: "FAIL" },
    ]);
    expect(t.warnings).toEqual([]);
  });

  test("an unreachable HQ warns once, makes one call and does not throw", async () => {
    const t = await setup();
    t.world.failIf = () => ({ kind: "unreachable", detail: "no route" });
    await t.sink.append("review.call", { card: "A-1" });
    expect(t.warnings).toHaveLength(1);
    expect(t.warnings[0]).toStartWith("could not record review.call on HQ: ");
    expect(t.world.calls).toHaveLength(1);
  });

  test("a lost reply makes one call and HQ holds one event", async () => {
    const t = await setup();
    t.world.loseReplyIf = () => ({ kind: "unreachable", detail: "connection lost" });
    await t.sink.append("review.call", { card: "A-1" });
    expect(t.warnings).toHaveLength(1);
    expect(t.world.calls).toHaveLength(1);
    expect(t.world.store((s) => s.eventsOfKind("review.call"))).toHaveLength(1);
  });
});

describe("the appendEvent op", () => {
  async function ask(input: string) {
    const w = await import("../../helpers/hq-world.ts");
    const world = new w.HqWorld(new FakeClock(1));
    const res = await w.run(["hq-store", "appendEvent", input], {
      home: world.home,
      clock: world.clock,
      env: w.SESSION_ENV,
    });
    return { res, stored: world.store((s) => s.listEvents().map((e) => e.kind)) };
  }

  test("a stored event answers its id", async () => {
    const { res } = await ask('{"kind":"review.call","data":{"card":"A-1"}}');
    expect(res.code).toBe(0);
    expect(JSON.parse(res.out)).toMatchObject({ ok: true, value: { id: expect.any(Number) } });
  });

  test("a bad kind exits 2 and stores nothing", async () => {
    const { res, stored } = await ask('{"kind":"Bad Kind","data":{}}');
    expect(res.code).toBe(2);
    expect(stored).not.toContain("Bad Kind");
    expect(stored).not.toContain("review.call");
  });

  test("data that is not a JSON object exits 2 and stores nothing", async () => {
    const before = (await ask('{"kind":"x.y","data":{}}')).stored.length;
    const { res, stored } = await ask('{"kind":"x.y","data":"text"}');
    expect(res.code).toBe(2);
    expect(stored.length).toBe(before - 1);
  });
});
