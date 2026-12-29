import { describe, expect, test } from "bun:test";
import { parseDecisionLine, tagUntagged } from "../../../src/core/decisions.ts";

const tag = (n: number) => `(decision d-${n.toString(16).padStart(8, "0")}, added 2026-11-01)`;

describe("tagUntagged", () => {
  const untagged = ["Plain rule one.", "- Dash rule two; with more."];
  const text = ["# Decisions", `- Tagged. ${tag(9)}`, ...untagged, "", `- Also. ${tag(8)}`].join(
    "\n",
  );
  const make = (t: string, file: string) =>
    `d-${(t.length + file.length).toString(16).padStart(8, "0")}`;

  test("adds one tag to each untagged line and changes nothing else", () => {
    const r = tagUntagged(text, "2026-12-11", make);
    const before = text.split("\n");
    const after = r.text.split("\n");
    expect(after).toHaveLength(before.length);
    expect(r.tagged).toHaveLength(2);
    before.forEach((line, i) => {
      if (parseDecisionLine(line) !== null || line === "" || line.startsWith("#"))
        expect(after[i]).toBe(line);
      else {
        const d = parseDecisionLine(after[i] ?? "");
        expect(d?.text).toBe(line.replace(/^- /, ""));
        expect(
          after[i]?.startsWith(line.startsWith("- ") ? `${line} (decision ` : `- ${line} (`),
        ).toBe(true);
        expect(d?.added).toBe("2026-12-11");
      }
    });
  });

  test("a second run changes nothing", () => {
    const once = tagUntagged(text, "2026-12-11", make);
    const twice = tagUntagged(once.text, "2026-12-12", make);
    expect(twice.text).toBe(once.text);
    expect(twice.tagged).toHaveLength(0);
  });
});
