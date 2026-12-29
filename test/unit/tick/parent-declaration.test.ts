import { describe, expect, test } from "bun:test";
import { declaresParent } from "../../../src/tick/tl-wake.ts";

describe("declaresParent", () => {
  test("a line that starts with Parent card counts, first or below a heading", () => {
    expect(declaresParent("Parent card: the work is in its sub-issues.\n\n## Goal\nx")).toBe(true);
    expect(declaresParent("## Goal\n\nSome text.\nParent card, no criteria by design.\n")).toBe(
      true,
    );
  });

  test("a card with criteria, an empty body, or the words inside a line does not", () => {
    expect(declaresParent("## Acceptance criteria\nC1 | kind: unit | assert: x")).toBe(false);
    expect(declaresParent("")).toBe(false);
    expect(declaresParent("This is not a Parent card line.")).toBe(false);
    expect(declaresParent("Parentcard")).toBe(false);
  });
});
