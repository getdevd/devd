import { describe, expect, test } from "bun:test";
import { FakeTracker } from "../../helpers/fake-tracker.ts";
import {
  at,
  conn,
  kinds,
  LINE,
  ONE,
  STATES,
  stale,
  tl,
  told,
  world,
} from "../../helpers/tick-stale-world.ts";

describe("devd tick, stale started cards", () => {
  test("a new spell restarts the clock after an Engineer ran", async () => {
    const w = await stale();
    at(w, 3);
    const id = w.seed("A-1", "running");
    await w.tick();
    expect(kinds(w, "tick.stale-clear")).toHaveLength(1);
    w.db((s) => void s.recordSessionExit(id, "stop"));
    at(w, 4);
    await w.tick();
    expect(kinds(w, "tick.stale-seen")).toHaveLength(2);
    at(w, 9.99);
    await w.tick();
    expect(told(w)).toEqual([]);
    at(w, 10);
    await w.tick();
    expect(told(w)).toHaveLength(1);
    const seen = w.db((s) => s.eventsOfKind("tick.stale-seen").map((e) => e.id));
    expect(w.events("tick.flag").map((e) => e.key)).toEqual([`stale:A-1:${seen[1]}`]);
  });

  test("a card in an unmapped state for one tick starts a new spell", async () => {
    const w = await stale();
    at(w, 1);
    w.fake.put("A-1", "Backlog");
    await w.tick();
    expect(kinds(w, "tick.stale-clear")).toHaveLength(1);
    w.fake.put("A-1", "In Progress");
    at(w, 2);
    await w.tick();
    expect(kinds(w, "tick.stale-seen")).toHaveLength(2);
    at(w, 7.9);
    await w.tick();
    expect(told(w)).toEqual([]);
    at(w, 8);
    await w.tick();
    expect(told(w)).toHaveLength(1);
  });

  test("the connection's own review state name decides", async () => {
    const states = [...STATES, { id: "s-check", name: "Checking" }];
    const c = conn("K");
    const w = world(
      { ...ONE, connections: { c: { ...c, states: { ...c.states, in_review: "Checking" } } } },
      { c: new FakeTracker(states) },
    );
    tl(w);
    w.fakes.c?.put("A-1", "Checking");
    w.fakes.c?.put("A-2", "In Review");
    await w.tick();
    at(w, 6);
    await w.tick();
    expect(kinds(w, "tick.stale-seen").map((e) => e.card)).toEqual(["A-1"]);
    expect(told(w).map((e) => e.text)).toEqual([LINE("A-1", "Checking")]);
  });

  test("each card keeps its own clock and project", async () => {
    const w = world(
      {
        ...ONE,
        connections: { c: conn("K"), d: conn("K2") },
        projects: {
          p: { repo: "/repo/p", connection: "c" },
          q: { repo: "/repo/q", connection: "d" },
        },
      },
      { d: new FakeTracker(STATES) },
    );
    tl(w);
    tl(w, "q");
    w.fakes.c?.put("A-1", "In Progress");
    w.fakes.d?.put("B-3", "In Progress");
    await w.tick();
    at(w, 2);
    w.fakes.c?.put("A-2", "In Progress");
    await w.tick();
    at(w, 3);
    const id = w.seed("A-1", "running");
    await w.tick();
    w.db((s) => void s.recordSessionExit(id, "stop"));
    at(w, 3.5);
    await w.tick();
    const seen = (card: string) =>
      w.db((s) =>
        s
          .eventsOfKind("tick.stale-seen")
          .filter((e) => e.data.card === card)
          .map((e) => e.id),
      );
    const keys = () => w.events("tick.flag").map((e) => String(e.key));
    at(w, 6);
    await w.tick();
    expect(keys()).toEqual([`stale:B-3:${seen("B-3")[0]}`]);
    at(w, 8);
    await w.tick();
    expect(keys()).toContain(`stale:A-2:${seen("A-2")[0]}`);
    expect(keys().some((k) => k.startsWith("stale:A-1"))).toBe(false);
    at(w, 9.5);
    await w.tick();
    expect(keys()).toContain(`stale:A-1:${seen("A-1")[1]}`);
    expect(told(w).map((e) => e.to)).toEqual(["tl:q", "tl:p", "tl:p"]);
  });
});
