import { describe, expect, test } from "bun:test";

const NAME = "DEVD_TEST_RUN_FILE_JOBS";

/** Loaded inside each test, so a base without `resolveFileJobs` fails by assertion. */
async function loadResolve() {
  const mod = await import("../../../src/verify/load.ts");
  const fn = "resolveFileJobs" in mod ? mod.resolveFileJobs : undefined;
  expect(fn).toBeDefined();
  if (fn === undefined) throw new Error("resolveFileJobs is not exported");
  return fn;
}

describe("resolveFileJobs", () => {
  test("a positive integer is passed on", async () => {
    const resolve = await loadResolve();
    expect(resolve({ [NAME]: "3" })).toEqual({ ok: true, value: 3 });
  });

  test("unset and empty are null", async () => {
    const resolve = await loadResolve();
    expect(resolve({})).toEqual({ ok: true, value: null });
    expect(resolve({ [NAME]: "" })).toEqual({ ok: true, value: null });
  });

  for (const bad of ["0", "-1", "2.5", "abc", " 4", "99999999999999999999"]) {
    test(`${JSON.stringify(bad)} is refused with the name and the value`, async () => {
      const resolve = await loadResolve();
      expect(resolve({ [NAME]: bad })).toEqual({ ok: false, error: { setting: NAME, value: bad } });
    });
  }
});
