/** The manifest schema of lint/test-tiers.ts: the optional `light` flag. */
import { expect, test } from "bun:test";
import { Manifest } from "../../../lint/test-tiers.ts";

const row = { file: "a.test.ts", why: "a file for the schema test", budget_s: 5 };

test("light: true is accepted, and so is a row with no light flag", () => {
  expect(Manifest.safeParse([{ ...row, light: true }]).success).toBe(true);
  expect(Manifest.safeParse([{ ...row, light: false }]).success).toBe(true);
  expect(Manifest.safeParse([row]).success).toBe(true);
});

test("a non-boolean light value is rejected", () => {
  for (const light of ["true", 1, null, []]) {
    expect(Manifest.safeParse([{ ...row, light }]).success).toBe(false);
  }
});
