import { describe, expect, test } from "bun:test";
import type { GateTimeProblem } from "../../../src/core/card-sections.ts";

/** The function is loaded inside each test, so a base without it fails by assertion. */
async function gateTimeCheck(description: string): Promise<GateTimeProblem | null> {
  const mod = await import("../../../src/core/card-sections.ts").catch(() => null);
  expect(mod?.gateTimeCheck).toBeDefined();
  return mod?.gateTimeCheck(description) ?? null;
}

const card = (files: string, gate: string, goal = "g") =>
  `## Goal\n\n${goal}\n\n## Files\n\n* \`${files}\`\n\n${gate}`;
const T = "test/unit/a.test.ts";

describe("gateTimeCheck", async () => {
  test("a card that names no test file in Files is not checked", async () => {
    expect(await gateTimeCheck(card("src/a.ts", ""))).toBeNull();
    expect(await gateTimeCheck(card("src/a.ts", "", "adds `x.test.ts`"))).toBeNull();
  });

  test("a test-file card without a usable Gate time line is missing", async () => {
    const missing: GateTimeProblem = { kind: "missing", file: T };
    expect(await gateTimeCheck(card(T, ""))).toEqual(missing);
    expect(await gateTimeCheck(card(T, "## Gate time\n\nbefore: 200 s\n"))).toEqual(missing);
    const fenced = "## Gate time\n\n```\nbefore: 200 s, after: 201 s\n```\n";
    expect(await gateTimeCheck(card(T, fenced))).toEqual(missing);
  });

  test("the limit is 5 s added", async () => {
    const at = (line: string) => gateTimeCheck(card(T, `## Gate time\n\n${line}\n`));
    expect(await at("before: 200 s, after: 205 s")).toBeNull();
    expect(await at("before: 200 s, after: 190 s")).toBeNull();
    expect(await at("before: 200 s, after: 205.1 s")).toEqual({
      kind: "too-slow",
      before: 200,
      after: 205.1,
      added: 205.1 - 200,
    });
    expect(await at("before: 200 s, after: 205.0000001 s")).toMatchObject({ kind: "too-slow" });
    expect(await at("before: 10.3 s, after: 15.3 s")).toBeNull();
    expect(await at("before: 200.5 s, after: 210 s")).toMatchObject({
      kind: "too-slow",
      added: 9.5,
    });
  });
});
