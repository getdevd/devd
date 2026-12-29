import { describe, expect, test } from "bun:test";
import { draftRecords } from "../../../src/core/card-criteria.ts";
import { classOf, criteriaOf, criterionNumbers } from "../../../src/pmv/pmv.ts";

const card = (...lines: string[]) => `## Acceptance criteria\n\n${lines.join("\n")}\n`;

describe("criterionNumbers", () => {
  test("reads the records of the acceptance criteria section only", () => {
    const text = [
      "## Goal",
      "C1 | kind: unit | assert: not a criterion",
      "## Acceptance criteria",
      "",
      "C1 | kind: unit | assert: first",
      "   continued text",
      "C2 | kind: pre-merge | assert: second",
      "## Notes",
      "C3 | kind: unit | assert: not a criterion either",
    ].join("\n");
    expect(criterionNumbers(draftRecords(text))).toEqual([1, 2]);
  });

  test("a card without the section has none", () => {
    expect(criterionNumbers(draftRecords("C1 | kind: unit | assert: a"))).toEqual([]);
  });
});

describe("classOf", () => {
  test("the kind names the class", () => {
    const [a, b, c] = draftRecords(
      card(
        "C1 | kind: e2e | actor: tick | host: hq | output: /var/proofs/a | assert: a",
        "C2 | kind: post-deploy | actor: tick | host: hq | output: /var/proofs/b | assert: b",
        "C3 | kind: unit | assert: [e2e] c",
      ),
    );
    expect([a, b, c].map((r) => (r === undefined ? "none" : classOf(r)))).toEqual([
      "e2e",
      "post-deploy",
      null,
    ]);
  });
});

describe("criteriaOf", () => {
  test("splits the criteria by kind", () => {
    const records = draftRecords(
      card(
        "C1 | kind: unit | assert: a",
        "C2 | kind: pre-merge | assert: b",
        "C3 | kind: e2e | actor: verifier | host: hq | output: /var/proofs/out.txt | assert: c",
        "C4 | kind: pre-merge | assert: d",
        "C5 | kind: post-merge | assert: e",
      ),
    );
    expect(criteriaOf(records)).toEqual({ checked: [1, 3], preMerge: [2, 4], postMerge: [5] });
    expect(criterionNumbers(records)).toEqual([1, 2, 3, 4, 5]);
  });

  test("a bracketed tag inside the assert changes no kind", () => {
    const records = draftRecords(
      card(
        "C1 | kind: pre-merge | assert: [unit] x",
        "C2 | kind: unit | assert: \\[post-merge\\] y",
      ),
    );
    expect(criteriaOf(records)).toEqual({ checked: [2], preMerge: [1], postMerge: [] });
  });
});
