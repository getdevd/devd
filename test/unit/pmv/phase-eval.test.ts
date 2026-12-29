import { describe, expect, test } from "bun:test";
import { draftRecords } from "../../../src/core/card-criteria.ts";
import { fitFindings } from "../../../src/pmv/pmv.ts";

const card = (...lines: string[]) =>
  `## Acceptance criteria\n\n${lines.map((l, i) => `C${i + 1} | ${l}`).join("\n")}\n`;

/** The three criteria that could never pass in the phase they were typed with. */
const BAD = {
  "staging post (capture and replay)":
    "kind: post-merge | host: hq | tools: staging-write | assert: Replay the captured request against staging; the post shows on the page",
  "five-brand run":
    "kind: post-merge | host: hq | tools: long-run | assert: Run the five-brand set end to end; all five brands report done",
  "Acme Co re-onboard":
    "kind: post-merge | host: hq | tools: live-post | assert: Re-onboard Acme Co on the live tenant; the brand page shows the new profile",
};

const GOOD = card(
  "kind: unit | assert: The parser reads the new field; the test exits 0",
  "kind: pre-merge | tools: staging-write | assert: Replay the captured request against staging; the post shows on the page",
  "kind: post-merge | host: hq | assert: The CLI prints its help; the help names the command",
);

describe("phase fit eval", () => {
  for (const [name, line] of Object.entries(BAD)) {
    test(`${name} gives one FAIL finding`, () => {
      const found = fitFindings(draftRecords(card(line)));
      expect(found).toHaveLength(1);
      expect(found[0]).toContain("[high] FAIL: criterion 1 is tagged [post-merge]");
      expect(found[0]).toContain("can never pass");
    });
  }

  test("a good set gives no finding", () => {
    expect(fitFindings(draftRecords(GOOD))).toEqual([]);
  });
});
