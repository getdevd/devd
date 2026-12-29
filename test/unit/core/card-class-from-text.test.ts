import { describe, expect, test } from "bun:test";

async function mod() {
  const m = await import("../../../src/core/card-sections.ts");
  expect(m.classOfCriteriaCount).toBeDefined();
  expect(m.classOfCardText).toBeDefined();
  return m;
}

const items = (n: number) =>
  Array.from({ length: n }, (_, i) => `C${i + 1} | kind: unit | assert: item ${i + 1}`).join("\n");

describe("class of a criteria count", () => {
  test("0 gives none; 1 to 3, 4 to 10 and 11 and more give their class", async () => {
    const { classOfCriteriaCount: f } = await mod();
    expect([0, 1, 3, 4, 10, 11, 40].map(f)).toEqual([
      null,
      "1-3",
      "1-3",
      "4-10",
      "4-10",
      "11+",
      "11+",
    ]);
  });
});

describe("class of a card text", () => {
  test("nested items and a list under the next ## heading do not change the count", async () => {
    const { classOfCardText: f } = await mod();
    const plain = `## Goal\n\nx\n\n## Acceptance criteria\n\n${items(3)}\n\n## Files\n\nx\n`;
    const busy = `## Goal\n\nx\n\n## Acceptance criteria\n\nC1 | kind: pre-merge | assert: a\n   C1 | kind: pre-merge | assert: sub\n   C2 | kind: pre-merge | assert: sub\nC2 | kind: pre-merge | assert: b\nC3 | kind: pre-merge | assert: c\n\n### Note\n\ntext\n\n## Files\n\n${items(12)}\n`;
    expect(f(plain)).toBe("1-3");
    expect(f(busy)).toBe(f(plain));
  });

  test("a text with no criteria heading, or no items under it, gives null", async () => {
    const { classOfCardText: f } = await mod();
    expect(f(`## Goal\n\n${items(5)}\n`)).toBeNull();
    expect(f("## Acceptance criteria\n\nnone\n")).toBeNull();
  });

  test("five criteria give 4-10 and twelve give 11+", async () => {
    const { classOfCardText: f } = await mod();
    expect(f(`## Acceptance criteria\n\n${items(5)}\n`)).toBe("4-10");
    expect(f(`## Acceptance criteria\n\n${items(12)}\n`)).toBe("11+");
  });
});
