/** A poll step that gave no report is an unreachable tracker, not a read one. */
import { expect, test } from "bun:test";
import { trackerReadable } from "../../../src/poll/cos-loop.ts";

test("no report, or an unreadable project, is not readable; all projects read is", () => {
  expect(trackerReadable(null)).toBe(false);
  expect(trackerReadable({ projects: [] })).toBe(true);
  expect(
    trackerReadable({
      projects: [
        {
          project: "p",
          kind: "unreadable",
          error: { kind: "unknown-project", project: "p" },
          followups: { told: 0, ownerTold: 0, failed: [] },
        },
      ],
    }),
  ).toBe(false);
});
