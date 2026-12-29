/** A rule over the whole host runs once in a pass, not once for each project. */
import { expect, spyOn, test } from "bun:test";
import * as prices from "../../../src/metrics/prices.ts";
import { listCards } from "../../../src/trackers/cards.ts";
import { C1, world } from "../../helpers/verify-landed-world.ts";

const loadSpy = spyOn(prices, "loadPriceRows");
const { produceMaintenance } = await import("../../../src/tick/rules.ts");

function rig(diskThrows: { on: boolean } = { on: false }) {
  const w = world(C1, null, undefined, { card: "A-1", project: "r" });
  const repo = w.ctx.config.projects?.r?.repo ?? "/r";
  Object.assign(w.ctx.config, {
    projects: {
      p: { repo, connection: "c" },
      q: { repo, connection: "c" },
      r: { repo, connection: "c" },
    },
    machines: { ...w.ctx.config.machines, w1: { slots: 1 } },
  });
  let reads = 0;
  Object.assign(w.ctx.seams.worker, {
    diskUse: async () => {
      reads++;
      if (diskThrows.on) throw new Error("ssh down");
      return 10;
    },
  });
  const records: string[] = [];
  /** One context is one pass: a fresh object stands for the next pass. */
  const pass = async () => {
    const ctx = { ...w.ctx, phase: (name: string) => void records.push(name) };
    const carry = { flags: [], rows: [], listOnce: listCards, forgetList: () => {} };
    for (const project of ["p", "q", "r"]) await produceMaintenance(project, ctx, carry);
  };
  const count = (name: string) => records.filter((r) => r === name).length;
  return { w, pass, count, reads: () => reads };
}

test("a pass over three projects reads the disk and the prices once", async () => {
  const t = rig();
  loadSpy.mockClear();
  await t.pass();
  expect(t.reads()).toBe(1);
  expect(loadSpy).toHaveBeenCalledTimes(1);
  expect(t.count("stalePrices")).toBe(1);
  expect(t.count("diskUse")).toBe(1);
  await t.pass();
  expect(t.reads()).toBe(2);
  expect(loadSpy).toHaveBeenCalledTimes(2);
});

test("a disk read that throws is one error and is not tried for a later project", async () => {
  const t = rig({ on: true });
  loadSpy.mockClear();
  await t.pass();
  expect(t.reads()).toBe(1);
  expect(loadSpy).toHaveBeenCalledTimes(1);
  const errors = t.w.store.eventsOfKind("tick.error");
  expect(errors).toHaveLength(1);
  expect(String(errors[0]?.data.error)).toContain("ssh down");
});

test("a rule of each project still runs for each project", async () => {
  const t = rig();
  await t.pass();
  expect(t.count("closeParents")).toBe(3);
});
