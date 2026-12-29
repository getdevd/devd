import { describe, expect, test } from "bun:test";
import type { GateEvent } from "../../../src/metrics/report.ts";

type Attempt = [card: string, tree: string | null | undefined, outcome: string];

const attempt = ([card, tree, outcome]: Attempt, n: number): GateEvent => ({
  kind: "verify.attempt",
  data: {
    card,
    attempt: n,
    outcome,
    duration_ms: 3000,
    error_code: null,
    ...(tree === undefined ? {} : { tree }),
  },
});

const events = (list: Attempt[]) => list.map(attempt);

async function causesOf(card: string, list: Attempt[]) {
  const mod = await import("../../../src/metrics/report.ts").catch(() => null);
  expect(typeof mod?.verifyLine).toBe("function");
  return mod?.verifyLine(card, events(list)).causes;
}

describe("verify attempts by cause", () => {
  test("a repeat is compared with the latest earlier attempt on the tree", async () => {
    expect(
      await causesOf("A-1", [
        ["A-1", "A", "failed"],
        ["A-1", "A", "failed"],
        ["A-1", "A", "passed"],
        ["A-1", "B", "passed"],
      ]),
    ).toEqual({ real: 2, duplicate: 1, flaky: 1, unknown: 0 });
    expect(
      await causesOf("A-1", [
        ["A-1", "A", "failed"],
        ["A-1", "A", "passed"],
        ["A-1", "A", "passed"],
      ]),
    ).toEqual({ real: 1, flaky: 1, duplicate: 1, unknown: 0 });
  });

  test("each card counts its first attempt on a tree as real", async () => {
    const list: Attempt[] = [
      ["A-1", "A", "passed"],
      ["A-2", "A", "passed"],
    ];
    expect((await causesOf("A-1", list))?.real).toBe(1);
    expect((await causesOf("A-2", list))?.real).toBe(1);
  });

  test("a missing or null tree is unknown, and no attempt gives zeros", async () => {
    expect(await causesOf("A-1", [["A-1", undefined, "passed"]])).toEqual({
      real: 0,
      flaky: 0,
      duplicate: 0,
      unknown: 1,
    });
    expect((await causesOf("A-1", [["A-1", null, "passed"]]))?.unknown).toBe(1);
    expect(await causesOf("A-1", [])).toEqual({ real: 0, flaky: 0, duplicate: 0, unknown: 0 });
  });

  test("guard: with the tree ignored the four attempts are all unknown", async () => {
    const list: Attempt[] = [
      ["A-1", "A", "failed"],
      ["A-1", "A", "failed"],
      ["A-1", "A", "passed"],
      ["A-1", "B", "passed"],
    ];
    const blind = list.map(([c, , o]): Attempt => [c, undefined, o]);
    expect((await causesOf("A-1", blind))?.unknown).toBe(4);
    expect((await causesOf("A-1", list))?.unknown).toBe(0);
  });
});
