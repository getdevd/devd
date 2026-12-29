import { describe, expect, test } from "bun:test";
import { WRITER_PROMPT } from "../../../src/tick/groom-seams.ts";
import { correctionRefusal, editRefusal } from "../../../src/tick/groom-state.ts";

const TITLE = "Add a greeting command";
const GOAL = "The tool `hello` prints a greeting for a name.";
const CRITERIA = [
  "C1 | kind: unit | repo: r | run: `bun test test/hello.test.ts` | output: ~/out/h.txt | assert: `hello Ada` prints `Hello, Ada!`.",
  "C2 | kind: unit | repo: r | run: `bun test test/hello.test.ts` | output: ~/out/h.txt | assert: `hello` prints `Hello, world!`.",
];
const withHeadings = (goal: string): string =>
  `## Goal\n\n${goal}\n\n## Acceptance criteria\n\n${CRITERIA.join("\n")}\n\n## Open decisions\n\nnone\n`;

const PLAIN: Record<string, string> = {
  prose: `${GOAL}\n\n1. It prints Hello, Ada! for Ada.\n2. It prints Hello, world! with no name.\n`,
  labels: `Goal: ${GOAL}\n\nAcceptance criteria:\n1. It prints Hello, Ada! for Ada.\n2. It prints Hello, world!\n`,
  "### headings": `### Goal\n\n${GOAL}\n\n### Acceptance criteria\n\n1. It prints Hello, Ada!\n2. It prints Hello, world!\n`,
};

describe("a stored card with no goal section", () => {
  for (const [name, text] of Object.entries(PLAIN)) {
    test(`a new text with both headings passes both checks (${name})`, () => {
      const before = { title: TITLE, text };
      const after = { title: TITLE, text: withHeadings(GOAL) };
      expect(correctionRefusal(before, after)).toBeNull();
      expect(editRefusal(before, after, "has no numbered acceptance criteria")).toBeNull();
    });
  }

  test("a new text with no goal section is refused as no card text", () => {
    const before = { title: TITLE, text: PLAIN.prose ?? "" };
    const after = { title: TITLE, text: `1. It prints.\n\n${CRITERIA.join("\n")}\n` };
    expect(editRefusal(before, after, "x")).toBe("the output is not a card text");
  });
});

describe("a stored card with a goal section", () => {
  const before = { title: TITLE, text: withHeadings(GOAL) };
  const after = { title: TITLE, text: withHeadings("Another goal entirely.") };

  test("another goal is refused with the present reason", () => {
    expect(editRefusal(before, after, "x")).toBe("the goal changed and no finding names it");
    expect(correctionRefusal(before, after)).toEqual({
      reason: "the goal changed; a correction keeps it",
      goal: true,
    });
  });
});

test("the writer prompt names both headings", () => {
  expect(WRITER_PROMPT).toContain("## Goal");
  expect(WRITER_PROMPT).toContain("## Acceptance criteria");
});
