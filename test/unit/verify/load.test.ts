import { describe, expect, test } from "bun:test";
import { resolveTestJobs } from "../../../src/verify/load.ts";

const JOBS = "DEVD_TEST_RUN_JOBS";

describe("resolveTestJobs", () => {
  test("unset everywhere is null: the runner's default", () => {
    expect(resolveTestJobs({}, undefined)).toEqual({ ok: true, value: null });
  });

  test("the config value is used when the env var is unset", () => {
    expect(resolveTestJobs({}, 2)).toEqual({ ok: true, value: 2 });
  });

  test("the env var overrides the config value", () => {
    expect(resolveTestJobs({ [JOBS]: "5" }, 2)).toEqual({ ok: true, value: 5 });
  });

  test("an empty env var counts as unset", () => {
    expect(resolveTestJobs({ [JOBS]: "" }, 2)).toEqual({ ok: true, value: 2 });
    expect(resolveTestJobs({ [JOBS]: "" }, undefined)).toEqual({ ok: true, value: null });
  });

  for (const bad of ["0", "-3", "many", "2.5", " 4", "4x", "99999999999999999999"]) {
    test(`${JSON.stringify(bad)} is refused with the setting name`, () => {
      const res = resolveTestJobs({ [JOBS]: bad }, 2);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toEqual({ setting: JOBS, value: bad });
    });
  }
});

/** Loaded inside each test, so a base without `slowestOf` fails by assertion, not by a load error. */
async function loadSlowestOf() {
  const mod = await import("../../../src/verify/load.ts");
  const fn = "slowestOf" in mod ? mod.slowestOf : undefined;
  expect(fn).toBeDefined();
  if (fn === undefined) throw new Error("slowestOf is not exported");
  return fn;
}

describe("slowestOf", () => {
  test("keeps the valid pairs in order and drops the others", async () => {
    const slowestOf = await loadSlowestOf();
    expect(slowestOf({ slowest: "a.test.ts=12.5,b.test.ts=3,bad,c.test.ts=x" })).toEqual([
      { file: "a.test.ts", seconds: 12.5 },
      { file: "b.test.ts", seconds: 3 },
    ]);
  });

  test("no slowest key and no load give an empty list", async () => {
    const slowestOf = await loadSlowestOf();
    expect(slowestOf({ run_s: "1.0" })).toEqual([]);
    expect(slowestOf(null)).toEqual([]);
  });

  test("gives at most 5 entries", async () => {
    const slowestOf = await loadSlowestOf();
    const seven = Array.from({ length: 7 }, (_, i) => `f${i}.test.ts=${i}.0`).join(",");
    expect(slowestOf({ slowest: seven })).toHaveLength(5);
  });
});
