import { describe, expect, test } from "bun:test";
import { checkRehearsalReport, describeResult } from "../../../src/pmv/rehearsal.ts";

const entry = (extra: Record<string, unknown>) => ({
  criteria: [{ n: 2, verdict: "CAN_RUN", evidence: "ran", ...extra }],
});

describe("a rehearsal report says whether the check reached its end", () => {
  test("a CAN_RUN entry without reached_end is refused with a line that names the entry", () => {
    const r = checkRehearsalReport(entry({}), [2]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("check 2");
  });

  test("reached_end false needs stopped_by", () => {
    const r = checkRehearsalReport(entry({ reached_end: false }), [2]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("check 2");
    expect(
      checkRehearsalReport(entry({ reached_end: false, stopped_by: "step 1: not installed" }), [2])
        .ok,
    ).toBe(true);
  });

  test("reached_end true is stored", () => {
    expect(checkRehearsalReport(entry({ reached_end: true }), [2]).ok).toBe(true);
  });

  test("a SETUP entry is stored with either value", () => {
    for (const reached_end of [true, false]) {
      const raw = {
        criteria: [{ n: 2, verdict: "SETUP", evidence: "e", cause: "c", reached_end }],
      };
      expect(checkRehearsalReport(raw, [2]).ok).toBe(true);
    }
  });

  test("the text for the Engineer and the review shows both fields", () => {
    const text = describeResult({
      card: "A-1",
      request: 1,
      session: "s",
      ended: "report",
      entries: [
        {
          n: 2,
          verdict: "CAN_RUN",
          evidence: "ran",
          untested: [],
          reached_end: false,
          stopped_by: "step 1",
        },
      ],
      checks: [],
      frame: "f",
    });
    expect(text).toContain("reached_end: false");
    expect(text).toContain("stopped_by: step 1");
  });
});
