import { describe, expect, test } from "bun:test";
import { describeDecidedError, parseDecided } from "../../../src/core/card-sections.ts";

const E1 = "D1 | scope: src/a/** | topic: retry | reason: fixed 3 times | by design";
const E2 = "D2 | scope: any | topic: naming | reason: owner chose it";
const block = (heading: string) =>
  `Goal\n\n${heading}\n- ${E1}\n* ${E2}\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: x`;

function errorOf(description: string) {
  const r = parseDecided(description);
  if (r.ok) throw new Error("expected an error");
  return r.error;
}

describe("parseDecided", () => {
  test("reads entries under Decided and under Accepted", () => {
    const want = [
      { id: "D1", scope: "src/a/**", topic: "retry", reason: "fixed 3 times | by design" },
      { id: "D2", scope: "any", topic: "naming", reason: "owner chose it" },
    ];
    for (const h of ["## Decided", "## Accepted", "## Decided  "]) {
      const r = parseDecided(block(h));
      expect(r.ok && r.value).toEqual(want);
    }
  });

  test("no heading and an empty section give no entries", () => {
    expect(parseDecided("Goal\n\nnothing")).toEqual({ ok: true, value: [] });
    expect(parseDecided("## Decided\n\n## Next\nprose")).toEqual({ ok: true, value: [] });
  });

  test("a bad line is an error with its line", () => {
    const cases: [string, string, number][] = [
      ["prose bullet", "G\n## Decided\n- just prose", 3],
      ["duplicate", `## Decided\n${E2}\n${E2}`, 3],
      ["leading zero", "## Decided\nD01 | scope: any | topic: t | reason: r", 2],
      ["zero", "## Decided\nD0 | scope: any | topic: t | reason: r", 2],
      ["no reason", "## Decided\nD1 | scope: any | topic: t", 2],
      ["empty topic", "## Decided\nD1 | scope: any | topic:  | reason: r", 2],
      ["abs scope", "## Decided\nD1 | scope: /abs/x | topic: t | reason: r", 2],
      ["dotdot scope", "## Decided\nD1 | scope: a/../b | topic: t | reason: r", 2],
      ["space scope", "## Decided\nD1 | scope: a b | topic: t | reason: r", 2],
      ["nested bullet", `## Decided\n- ${E2}\n  - ${E1}`, 3],
      ["fence line", "## Decided\n```\nD1 | scope: any | topic: t | reason: r\n```", 2],
      ["two headings", `## Decided\n${E2}\n\n## Accepted\n${E1}`, 4],
    ];
    for (const [name, text, line] of cases) {
      expect({ name, line: errorOf(text).line }).toEqual({ name, line });
    }
  });

  test("fences hide headings", () => {
    expect(parseDecided("```\n## Decided\nprose\n```")).toEqual({ ok: true, value: [] });
    const four = "````\n```\n~~~\n## Decided\nprose";
    expect(parseDecided(four)).toEqual({ ok: true, value: [] });
  });

  test("describeDecidedError names the line, the text and the form", () => {
    const text = describeDecidedError(errorOf("G\n## Decided\n- just prose"));
    expect(text).toStartWith("malformed Decided section, line 3:");
    expect(text).toContain("just prose");
    expect(text).toContain("D<n> | scope:");
    expect(text).not.toContain("\n");
  });
});
