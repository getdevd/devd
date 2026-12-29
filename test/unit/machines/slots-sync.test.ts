import { expect, test } from "bun:test";
import { syncProjectKeys } from "../../../src/machines/config-sync.ts";
import { type FakeWorker, workerConfigs } from "./config-sync.test.ts";

const HQ = { machines: { w1: { slots: 3 } }, projects: { a: { repo: "/hq/a" } } };
const file = (extra: object): FakeWorker => ({
  text: `${JSON.stringify({ keep: 1, projects: { a: { repo: "/w" } }, ...extra })}\n`,
  writes: 0,
});
const read = (w: FakeWorker) => JSON.parse(w.text);

test("a sync writes engineer_slots from HQ to a file that lacks it or holds another number", async () => {
  for (const extra of [{}, { engineer_slots: 2 }]) {
    const w = file(extra);
    const res = await syncProjectKeys(workerConfigs({ w1: w }), "w1", HQ);
    expect(res.mismatches).toEqual([]);
    expect(res.wrote).toBe(true);
    expect(read(w)).toEqual({ keep: 1, projects: { a: { repo: "/w" } }, engineer_slots: 3 });
  }
});

test("a sync writes nothing when the worker already holds the HQ number", async () => {
  const w = file({ engineer_slots: 3 });
  const res = await syncProjectKeys(workerConfigs({ w1: w }), "w1", HQ);
  expect(res).toMatchObject({ wrote: false, mismatches: [] });
  expect(w.writes).toBe(0);
});
