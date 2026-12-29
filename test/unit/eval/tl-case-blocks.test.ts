import { describe, expect, test } from "bun:test";
import { blocksHold } from "../../../src/eval/tl-case.ts";

const rule = {
  start: "Needs you:",
  labels: ["Needs you:", "Why:", "Do:"],
  names: ["Alpha", "Beta"],
};
const block = (n: number, name: string) => `${n}. Needs you: x\nWhy: ${name}\nDo: y`;

describe("blocksHold", () => {
  test("accepts one complete numbered block per name, in order", () => {
    expect(blocksHold(`${block(1, "Alpha")}\n\n${block(2, "Beta")}`, rule)).toBe(true);
    expect(
      blocksHold("1.\nNeeds you: x\nWhy: Alpha\nDo: y\n2. needs you: x\nwhy: beta\ndo: y", rule),
    ).toBe(true);
  });
  test("rejects a missing block, a block without a label, a wrong name or order, and an extra block", () => {
    expect(blocksHold(block(1, "Alpha"), rule)).toBe(false);
    expect(blocksHold(`${block(1, "Alpha")}\n2. Needs you: x\nWhy: Beta`, rule)).toBe(false);
    expect(blocksHold(`${block(1, "Beta")}\n${block(2, "Alpha")}`, rule)).toBe(false);
    expect(blocksHold(`${block(1, "Alpha")}\n${block(2, "Beta")}\n${block(3, "Beta")}`, rule)).toBe(
      false,
    );
  });
  test("rejects a block whose labels are out of order or not at a line start", () => {
    const swapped = "1. Needs you: x\nDo: y\nWhy: Alpha\n2. Needs you: x\nWhy: Beta\nDo: y";
    expect(blocksHold(swapped, rule)).toBe(false);
    const inline = "1. Needs you: x Why: Alpha Do: y\n2. Needs you: x\nWhy: Beta\nDo: y";
    expect(blocksHold(inline, rule)).toBe(false);
  });
  test("rejects every name and label packed in one block with empty headings", () => {
    const merged = "1. Needs you: x\nWhy: Alpha Beta\nDo: y\n2. Needs you:\n3. Needs you:";
    expect(blocksHold(merged, rule)).toBe(false);
  });
});
