import { describe, expect, test } from "bun:test";
import { draftRecords } from "../../../src/core/card-criteria.ts";
import { criteriaOf, criterionNumbers } from "../../../src/pmv/pmv.ts";

const card = (...lines: string[]) => `## Acceptance criteria\n\n${lines.join("\n")}\n`;

describe("the post-merge kind", () => {
  test("splits the criteria by who checks them", () => {
    const records = draftRecords(
      card(
        "C1 | kind: unit | assert: a landed check.",
        "C2 | kind: post-merge | assert: on main: `bun test`.",
        "C3 | kind: post-merge | assert: on main too.",
        "C4 | kind: pre-merge | assert: proved before.",
      ),
    );
    expect(criteriaOf(records)).toEqual({ checked: [1], preMerge: [4], postMerge: [2, 3] });
    expect(criterionNumbers(records)).toEqual([1, 2, 3, 4]);
  });
});
