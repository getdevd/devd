import { expect, test } from "bun:test";
import { syncProjectKeys } from "../../../src/machines/config-sync.ts";
import { type FakeWorker, workerConfigs } from "./config-sync.test.ts";

const ENTRY = { secret_project: "secret-proj-x", bases: ["a@b.co"], secret_id: "sid-123" };
const mk = (cfg: object): FakeWorker => ({ text: `${JSON.stringify(cfg)}\n`, writes: 0 });
const read = (w: FakeWorker) => JSON.parse(w.text);

test("a worker gets HQ's entry, whether it has none or another", async () => {
  for (const have of [{}, { staging_signin: { secret_project: "old", bases: ["x@y.zz"] } }]) {
    const w = mk({ keep: 1, ...have });
    const res = await syncProjectKeys(workerConfigs({ w1: w }), "w1", { staging_signin: ENTRY });
    expect(res.mismatches).toEqual([]);
    expect(read(w)).toEqual({ keep: 1, staging_signin: ENTRY });
  }
});

test("a worker keeps no entry when HQ has none, and projects may be empty", async () => {
  for (const hq of [{}, { projects: {} }]) {
    const w = mk({ keep: 1, staging_signin: ENTRY });
    await syncProjectKeys(workerConfigs({ w1: w }), "w1", hq);
    expect(read(w)).toEqual({ keep: 1 });
  }
});

test("a second sync writes nothing, and a worker with no file is left alone", async () => {
  const w = mk({ keep: 1 });
  const t = workerConfigs({ w1: w, w2: { text: "", writes: 0 } });
  await syncProjectKeys(t, "w1", { staging_signin: ENTRY });
  await syncProjectKeys(t, "w1", { staging_signin: ENTRY });
  expect(w.writes).toBe(1);
  const none = await syncProjectKeys(t, "w2", { staging_signin: ENTRY });
  expect(none.mismatches).toEqual([]);
  expect(none.wrote).toBe(false);
});

test("a failed write names the machine and key, never the entry", async () => {
  const w = { ...mk({ keep: 1 }), writeFails: true };
  const res = await syncProjectKeys(workerConfigs({ w1: w }), "w1", { staging_signin: ENTRY });
  expect(res.mismatches).toHaveLength(1);
  expect(res.mismatches[0]).toContain("machine w1: key staging_signin");
  const text = JSON.stringify(res);
  expect(text).not.toContain("secret-proj-x");
  expect(text).not.toContain("sid-123");
});

test("an existing empty object file gets the entry, a missing file does not", async () => {
  const w = { text: "{}\n", writes: 0 };
  const res = await syncProjectKeys(workerConfigs({ w1: w }), "w1", { staging_signin: ENTRY });
  expect(res.mismatches).toEqual([]);
  expect(JSON.parse(w.text)).toEqual({ staging_signin: ENTRY });
});
