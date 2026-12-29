import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { METRIC_FILES, measureGate } from "../../../src/cli/retro-solve-gate.ts";

const finding = { shapes: ["gate-rerun"] };
const FAULT = "gate-rerun: the card-day total counts the same turns twice for this card";
const gate = (change: string, measuring_fault?: string) =>
  measureGate(finding, { change, ...(measuring_fault === undefined ? {} : { measuring_fault }) });

describe("measureGate", () => {
  test("a measure change without a fault line is refused; with one it passes", () => {
    const change =
      "Change the baseline in src/metrics/top.ts from the median to the 90th percentile";
    expect(gate(change)?.startsWith("the change edits how the measure is counted")).toBe(true);
    expect(gate(change, FAULT)).toBeNull();
  });

  test.each([
    "edit src/metrics/slow-loop.ts",
    "edit slow-loop.ts",
    "edit ./src/tick/../metrics/top.ts",
    "raise retro.thresholds",
    "set thresholds.card_tokens to 9",
    "lower SLOW_LOOP_THRESHOLDS",
    "edit src/metrics",
    "edit src/metrics/top.ts.",
    "edit top.ts.",
  ])("%s is caught, and passes with the valid line", (change) => {
    expect(gate(change)).not.toBeNull();
    expect(gate(change, FAULT)).toBeNull();
  });

  test("the evidence rules", () => {
    const change = "edit src/metrics/top.ts";
    expect(gate(change, "gate-rerun")).not.toBeNull();
    expect(gate(change, "gate-rerun: wrong")).not.toBeNull();
    expect(gate(change, "gate-rer: the card-day total counts the same turns twice")).not.toBeNull();
    const unknown = "other: the card-day total counts the same turns twice";
    expect(gate(change, unknown)).not.toBeNull();
    expect(gate(change, `${unknown}\n${FAULT}`)).toBeNull();
  });

  test("a change that names no measure is allowed", () => {
    expect(gate("edit src/core/config.ts")).toBeNull();
    expect(gate("run the affected tests only")).toBeNull();
    // A path that resolves outside src/metrics is not a measure path.
    expect(gate("edit src/metrics/..")).toBeNull();
    expect(gate("edit src/metrics/../core/config.ts")).toBeNull();
    expect(measureGate(finding, { change: "run fewer tests" })).toBeNull();
  });

  test("METRIC_FILES lists every file of src/metrics", () => {
    const files = readdirSync("src/metrics").filter((f) => f.endsWith(".ts"));
    expect([...METRIC_FILES].sort()).toEqual(files.sort());
  });
});
