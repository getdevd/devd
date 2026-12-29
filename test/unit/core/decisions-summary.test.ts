import { describe, expect, test } from "bun:test";
import { DECISIONS_PRINT_MAX_CHARS, decisionsSummaryPrint } from "../../../src/core/decisions.ts";

const PATH = "/home/x/.devd/decisions.md";
const tag = (n: number) => `(decision d-${n.toString(16).padStart(8, "0")}, added 2026-11-01)`;
const id = (n: number) => `d-${n.toString(16).padStart(8, "0")}`;

/** The summary lines of a print: the lines that start with "- ". */
const summaries = (out: string) => out.split("\n").filter((l) => l.startsWith("- "));

const LONG_FIRST = `${"Agents keep every owner message short and plain, and they never".padEnd(190, " use")}extraordinarilylongwordthatcrossesthecut and goes on.`;
const fixture = [
  `- ${LONG_FIRST} Second sentence. ${tag(1)}`,
  `- Never call the "Release Candidate Name Here" job by hand; ask the TL first. More words. ${tag(2)}`,
  `- Short rule. ${tag(3)}`,
  `- ${"word ".repeat(20)}use the "quoted name that is long enough to cross the cut line of one summary" now and then continue to talk. ${tag(4)}`,
];

describe("decisionsSummaryPrint", () => {
  const out = summaries(decisionsSummaryPrint(PATH, `${fixture.join("\n")}\n`));

  test("no summary is over 160 characters and each ends with its id", () => {
    expect(out).toHaveLength(4);
    out.forEach((l, i) => {
      expect(l.length).toBeLessThanOrEqual(160);
      expect(l.endsWith(` (${id(i + 1)})`)).toBe(true);
    });
  });

  test("a long first sentence is not cut in the middle of a word", () => {
    expect(out[0]).not.toContain("extraordinary");
    expect(out[0]).toMatch(/…\s\(d-00000001\)$/);
  });

  test("a line with `; ` before its first `. ` is cut at the `; `", () => {
    expect(out[1]).toBe(`- Never call the "Release Candidate Name Here" job by hand (${id(2)})`);
  });

  test("a short one-sentence decision is whole", () => {
    expect(out[2]).toBe(`- Short rule. (${id(3)})`);
  });

  test("a cut never ends inside a quoted name", () => {
    expect(out[3]).not.toContain('"');
    expect(out[3]).not.toContain("quoted");
  });

  test("a doubled text fits and ends with the path line", () => {
    const many = Array.from(
      { length: 90 },
      (_, i) => `- ${"Rule text goes here and on. ".repeat(12)} ${tag(i + 1)}`,
    ).join("\n");
    for (const text of [many, `${many}\n${many}`]) {
      const print = decisionsSummaryPrint(PATH, text);
      expect(print.length).toBeLessThanOrEqual(DECISIONS_PRINT_MAX_CHARS);
      expect(print.trimEnd().endsWith(PATH)).toBe(true);
    }
  });

  test("a sentence end inside brackets or after e.g. does not end the summary", () => {
    const text = [
      `- Use secrets (e.g. from staging; never prod) freely. Next. ${tag(5)}`,
      `- Use things, e.g. the staging ones; then more. ${tag(6)}`,
    ].join("\n");
    const [a, b] = summaries(decisionsSummaryPrint(PATH, text));
    expect(a).toBe(`- Use secrets (e.g. from staging; never prod) freely. (${id(5)})`);
    expect(b).toBe(`- Use things, e.g. the staging ones (${id(6)})`);
  });

  test("a word across the cut is dropped whole and the last kept word is complete", () => {
    // Whole words, then a long word that crosses the 160 character limit.
    const head = "alpha beta gamma delta ".repeat(6).trimEnd();
    const text = `- ${head} crossingtheboundaryword and more words follow here. ${tag(7)}`;
    const [line] = summaries(decisionsSummaryPrint(PATH, text));
    expect(line).toBe(`- ${head}… (${id(7)})`);
  });
});
