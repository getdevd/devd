import { describe, expect, test } from "bun:test";
import { validEvidence } from "../../helpers/outside-session-evidence.ts";

const valid = {
  review: "PASS",
  gate: "PASS",
  reviewedCommit: "fixture-commit",
  gatedCommit: "fixture-commit",
  gateCommand: "fixture-gate",
  elapsedSeconds: 600,
};
describe("offline evidence checker", () => {
  test("accepts a complete record at the time limit", () =>
    expect(validEvidence(valid)).toBe(true));
  for (const field of ["reviewedCommit", "gateCommand"])
    test(`rejects missing ${field}`, () => {
      const without = Object.fromEntries(Object.entries(valid).filter(([key]) => key !== field));
      expect(Object.hasOwn(without, field)).toBe(false);
      expect(validEvidence(without)).toBe(false);
    });
  for (const change of [
    { review: undefined },
    { review: "FAIL" },
    { gate: undefined },
    { gate: "FAIL" },
    { reviewedCommit: undefined },
    { reviewedCommit: "" },
    { gatedCommit: undefined },
    { gatedCommit: "different" },
    { gateCommand: undefined },
    { gateCommand: "" },
    { elapsedSeconds: undefined },
    { elapsedSeconds: -1 },
    { elapsedSeconds: Number.NaN },
    { elapsedSeconds: Number.POSITIVE_INFINITY },
    { elapsedSeconds: 700 },
  ])
    test(`rejects ${JSON.stringify(change)}`, () =>
      expect(validEvidence({ ...valid, ...change })).toBe(false));
});
