import { expect, test } from "bun:test";

const load = async () => {
  const mod = await import("../../../src/core/role-rank.ts").catch(() => null);
  expect(mod?.mayActAs).toBeDefined();
  return mod?.mayActAs ?? (() => false);
};

test("roles nest: an EM passes TL and Engineer checks, a TL passes Engineer checks", async () => {
  const mayActAs = await load();
  expect(["em", "tl", "engineer"].map((r) => mayActAs(r, "engineer"))).toEqual([true, true, true]);
  expect(["em", "tl", "engineer"].map((r) => mayActAs(r, "tl"))).toEqual([true, true, false]);
  expect(["em", "tl", "engineer"].map((r) => mayActAs(r, "em"))).toEqual([true, false, false]);
});

test("an unknown, groomer or missing role passes nothing", async () => {
  const mayActAs = await load();
  for (const r of ["wizard", "groomer", "", null, undefined]) {
    expect(mayActAs(r, "engineer")).toBe(false);
    expect(mayActAs(r, "tl")).toBe(false);
    expect(mayActAs(r, "em")).toBe(false);
  }
});
