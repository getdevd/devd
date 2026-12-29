import { expect, test } from "bun:test";
import { WRITER_PROMPT } from "../../../src/tick/groom-seams.ts";
import { outputVerdict } from "../../../src/tick/groom-state.ts";

const line = (n: number, words: string) => `C${n} | kind: unit | assert: ${words}`;
const card = (lines: string[], goal = "See C4 for the end."): string =>
  [
    "## Goal",
    goal,
    "",
    "## Decided",
    "D1 | scope: src/a.ts | topic: first | reason: one",
    "",
    "## Acceptance criteria",
    ...lines,
    "",
    "## Open decisions",
    "",
    "none",
    "",
    "## Not in this card",
    "Nothing; C4 stays as it is.",
    "",
  ].join("\n");

const four = ["a one", "b two", "c three", "d four; same as C3 and `C3`"];
const stored = card(four.map((w, i) => line(i + 1, w)));
const before = { title: "T", text: stored };
const run = (lines: string[], findings = "C2 must go", goal?: string) => {
  const v = outputVerdict(findings, before, { title: "T", text: card(lines, goal) });
  return { text: v.after.text, refusal: v.found?.reason ?? null };
};

test("an output with the numbers 1, 3 and 4 is numbered again", () => {
  const r = run([line(1, "a one"), line(3, "c three"), line(4, "d four; same as C3 and `C3`")]);
  expect(r.refusal).toBeNull();
  expect(r.text).toBe(
    card(
      [line(1, "a one"), line(2, "c three"), line(3, "d four; same as C2 and `C3`")],
      "See C3 for the end.",
    ).replace("Nothing; C4 stays", "Nothing; C3 stays"),
  );
});

test("a reference in another section and in a criterion names the third", () => {
  const r = run(
    [line(1, "a one"), line(3, "c three"), line(4, "d four; see criterion 4")],
    "C2 must go. C4 changes",
  );
  expect(r.text).toContain("assert: d four; see criterion 3");
  expect(r.text).toContain("Nothing; C3 stays as it is.");
});

test("an output that also drops the third criterion is refused", () => {
  const r = run([line(1, "a one"), line(4, "d four; same as C3 and `C3`")]);
  expect(r.refusal).toBe("criterion 3 was removed or replaced and no finding names it");
});

test("an output that still refers to the removed criterion is refused with both names", () => {
  const r = run(
    [line(1, "a one"), line(3, "c three"), line(4, "d four; see C2")],
    "C2 must go. C4 changes",
  );
  expect(r.refusal).toContain("C4");
  expect(r.refusal).toContain("C2");
});

test("numbers that fall, repeat or are new in a gap are refused", () => {
  const l = (n: number) => line(n, four[n - 1] ?? "x");
  expect(run([l(1), l(4), l(3)]).refusal).not.toBeNull();
  expect(run([l(1), l(3), l(3), l(4)]).refusal).not.toBeNull();
  expect(run([l(1), l(3), line(5, "new"), l(4)]).refusal).not.toBeNull();
});

test("the instruction of the writer holds the sentence about the gap", () => {
  expect(WRITER_PROMPT).toContain(
    "To remove a criterion, delete its line, keep the numbers of the other criteria and leave the gap",
  );
});

test("the last criterion may go, and a reference to it is refused", () => {
  const l = (n: number) => line(n, four[n - 1] ?? "x");
  const gone = outputVerdict("C4 must go", before, { title: "T", text: card([l(1), l(2), l(3)]) });
  expect(gone.found?.reason ?? "").toContain("C4");
});
