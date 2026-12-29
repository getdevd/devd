import { describe, expect, test } from "bun:test";
import { readGroom } from "../../../src/tick/groom-state.ts";
import type { UnitInput } from "../../../src/tick/groom-unit.ts";
import { groomRig } from "../../helpers/groom-rig.ts";

const loadUnit = () => import("../../../src/tick/groom-unit.ts").catch(() => null);
const INPUT: UnitInput = { project: "p", card: "P-1", phase: "review", findings: "" };
const queries = (w: Awaited<ReturnType<typeof groomRig>>) =>
  w.store.eventsOfKind("groom.units-query").map((e) => e.data.ok);
const told = (w: Awaited<ReturnType<typeof groomRig>>) =>
  w.store.messagesSince(0).filter((m) => m.text.includes("systemd units"));

describe("the most units at once", () => {
  test("at the default of 3 the pass launches nothing and counts no failure", async () => {
    const mod = await loadUnit();
    expect(mod?.launchUnit).toBeDefined();
    const w = await groomRig({ runUnits: false });
    w.units.base = 3;
    await w.pass();
    await w.pass();
    expect(w.units.launches).toHaveLength(0);
    expect(readGroom(w.store, "p")).toMatchObject({ status: "open", failures: 0 });
    w.units.base = 2;
    await w.pass();
    expect(w.units.launches).toHaveLength(1);
  });

  test("with one unit and three keys ready the pass launches two", async () => {
    const w = await groomRig({ projects: ["p", "q", "r"], runUnits: false });
    w.units.base = 1;
    for (const project of ["p", "q", "r"]) await w.pass(project);
    expect(w.units.launches).toHaveLength(2);
  });

  test("the count is read each pass: dead claims left behind do not hold a slot", async () => {
    const w = await groomRig({ runUnits: false, tick: { groom_max_concurrent: 1 } });
    w.units.base = 0;
    await w.pass();
    expect(w.units.launches).toHaveLength(1);
    // The unit died and left its claim; the query reports 0, so a new key launches at once.
    w.units.fixed = 0;
    const mod = await loadUnit();
    expect(mod?.launchUnit(w.ctx, "devd-groom-other", "review", INPUT)).toBe("launched");
    w.units.fixed = 1;
    expect(mod?.launchUnit(w.ctx, "devd-groom-third", "review", INPUT)).toBe("full");
  });
});

describe("a failed query", () => {
  test("launches nothing, stores one event for each pass and counts no failure", async () => {
    const w = await groomRig({ runUnits: false });
    w.units.fixed = null;
    await w.pass();
    expect(w.units.launches).toHaveLength(0);
    expect(queries(w)).toEqual([false]);
    expect(readGroom(w.store, "p")?.failures).toBe(0);
  });

  test("the tenth failed pass tells the owner once, in one write with its event", async () => {
    const w = await groomRig({ runUnits: false });
    w.units.fixed = null;
    for (let i = 0; i < 9; i++) await w.pass();
    expect(queries(w)).toHaveLength(9);
    expect(told(w)).toHaveLength(0);
    // A crash between the event and the message leaves neither.
    const real = w.store.addDevdMessage.bind(w.store);
    let crash = true;
    w.store.addDevdMessage = (m) => {
      if (crash) {
        crash = false;
        throw new Error("crash between the event and the message");
      }
      return real(m);
    };
    await w.pass();
    expect(queries(w)).toHaveLength(9);
    expect(told(w)).toHaveLength(0);
    await w.pass();
    expect(queries(w)).toHaveLength(10);
    expect(told(w)).toHaveLength(1);
    await w.pass();
    expect(queries(w)).toHaveLength(11);
    expect(told(w)).toHaveLength(1);
  });

  test("a working query ends the streak: ten more failures later give one new message", async () => {
    const mod = await loadUnit();
    expect(mod?.launchUnit).toBeDefined();
    const w = await groomRig({ runUnits: false });
    const launch = (n: number) => mod?.launchUnit(w.ctx, `devd-groom-k${n}`, "review", INPUT);
    w.units.fixed = null;
    for (let i = 0; i < 10; i++) launch(i);
    expect(told(w)).toHaveLength(1);
    w.units.fixed = 0;
    launch(100);
    expect(queries(w).at(-1)).toBe(true);
    launch(101);
    expect(queries(w).filter((ok) => ok)).toHaveLength(1);
    w.units.fixed = null;
    for (let i = 0; i < 9; i++) launch(200 + i);
    expect(told(w)).toHaveLength(1);
    launch(300);
    expect(told(w)).toHaveLength(2);
  });
});
