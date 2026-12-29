import { describe, expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";

const SEC = 1000;
const flush = () => new Promise<void>((r) => setImmediate(r));

describe("a tick call that starts just before the held-back time", () => {
  test("is cut when the held-back time starts, even with the whole rest of the budget as its limit", async () => {
    const mod = await import("../../../src/tick/calls.ts").catch(() => null);
    expect(mod?.TickCalls).toBeDefined();
    expect(typeof mod?.TickCalls.prototype.holdBack).toBe("function");
    if (mod === null) return;
    const clock = new FakeClock(1_000_000);
    const calls = new mod.TickCalls(clock, { budgetMs: 100 * SEC, rowsMs: 100 * SEC });
    calls.holdBack(15 * SEC);
    // 20 s before the held-back time starts, a call with the rest of the budget as its limit.
    clock.advance(65 * SEC);
    let outcome = "pending";
    const pending = calls
      .call("spawn", () => new Promise<never>(() => {}), calls.remainingMs())
      .then(
        () => {
          outcome = "done";
        },
        (e: Error) => {
          outcome = e.message;
        },
      );
    await flush();
    clock.advance(20 * SEC - 1);
    await flush();
    expect(outcome).toBe("pending");
    clock.advance(1);
    await pending;
    expect(outcome).toContain("cancelled");
    // The held-back 15 s are intact.
    expect(calls.remainingMs()).toBe(15 * SEC);
  });
});

describe("the exit batches of a pass", () => {
  test("are one allowance for the scans of all projects, and never go below none", async () => {
    const mod = await import("../../../src/tick/calls.ts").catch(() => null);
    expect(mod?.TickCalls).toBeDefined();
    expect(typeof mod?.TickCalls.prototype.useBatches).toBe("function");
    if (mod === null) return;
    const calls = new mod.TickCalls(new FakeClock(1_000_000), { budgetMs: 100 * SEC });
    expect(calls.exitBatchesLeft).toBe(3);
    // The first project's scan used two of the three; the second project may read one.
    calls.useBatches(2);
    expect(calls.exitBatchesLeft).toBe(1);
    calls.useBatches(5);
    expect(calls.exitBatchesLeft).toBe(0);
  });
});
