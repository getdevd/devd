import { describe, expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import * as calls from "../../../src/tick/calls.ts";

const SEC = 1000;

describe("the rows budget of the tick stage", () => {
  test("is 45 s, and the slow tell and read share is 25 s", () => {
    expect(Reflect.get(calls, "TICK_ROWS_BUDGET_MS")).toBe(45 * SEC);
    expect(calls.TICK_SLOW_STAGES_MS).toBe(25 * SEC);
  });

  test("no new row starts 45 s after the tick stage starts, and the stages after it are free", () => {
    const clock = new FakeClock(1_000_000);
    const c = new calls.TickCalls(clock);
    clock.advance(30 * SEC); // slow stages before the tick do not count
    c.holdBack(6 * SEC);
    clock.advance(44 * SEC);
    expect(c.ended()).toBe(false);
    clock.advance(1 * SEC);
    expect(c.ended()).toBe(true);
    c.holdBack(0);
    expect(c.ended()).toBe(false);
  });

  test("a pass without a held-back time has no rows budget", () => {
    const clock = new FakeClock(1_000_000);
    const c = new calls.TickCalls(clock);
    clock.advance(100 * SEC);
    expect(c.ended()).toBe(false);
  });
});
