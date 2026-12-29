import { describe, expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";

type CallsLib = typeof import("../../../src/tick/calls.ts");
type ScopeLib = typeof import("../../../src/core/call-scope.ts");

let scopeOf: ScopeLib["currentCallScope"] = () => undefined;

/** The new code loads inside the test, so a base without it fails by assertion. */
async function lib(): Promise<CallsLib> {
  const calls = await import("../../../src/tick/calls.ts").catch(() => null);
  const scope = await import("../../../src/core/call-scope.ts").catch(() => null);
  expect(calls?.TickCalls?.prototype.slow).toBeDefined();
  if (calls === null || scope === null) throw new Error("the call modules are missing");
  scopeOf = scope.currentCallScope;
  return calls;
}

const never = () => new Promise<never>(() => {});
const settle = async () => {
  for (let i = 0; i < 50; i++) await Promise.resolve();
};
const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

describe("slow tell and tracker.card calls", () => {
  test("a tell that never answers is cancelled at 5 s with one error; a late reply is dropped", async () => {
    const { TickCalls } = await lib();
    const clock = new FakeClock(0);
    const calls = new TickCalls(clock);
    let signal: AbortSignal | undefined;
    let reply: (v: string) => void = () => {};
    const late = new Promise<string>((r) => {
      reply = r;
    });
    const errors: string[] = [];
    const run = calls
      .slow("tell", "A-1", "tell", () => {
        signal = scopeOf()?.signal;
        return late;
      })
      .then(
        (v) => errors.push(`applied ${v}`),
        (e: unknown) => errors.push(messageOf(e)),
      );
    clock.advance(4_999);
    await settle();
    expect(errors).toEqual([]);
    expect(signal?.aborted).toBe(false);
    clock.advance(1);
    await run;
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("no answer within 5 s");
    expect(signal?.aborted).toBe(true);
    reply("late");
    await settle();
    expect(errors).toHaveLength(1);
    let again = 0;
    await expect(calls.slow("tell", "A-1", "tell", async () => again++)).rejects.toThrow(
      "cancelled earlier",
    );
    expect(again).toBe(0);
  });

  test("a tracker.card read that never answers is cut at 5 s; the card is not read again; the next is", async () => {
    const { TickCalls } = await lib();
    const clock = new FakeClock(0);
    const calls = new TickCalls(clock);
    const applied: string[] = [];
    let reply: (v: string) => void = () => {};
    const late = new Promise<string>((r) => {
      reply = r;
    });
    const first = calls
      .slow("tracker.card", "A-1", "tracker.card", () => late)
      .then(
        (v) => {
          applied.push(v);
          return "applied";
        },
        (e: unknown) => messageOf(e),
      );
    clock.advance(5_000);
    expect(await first).toContain("no answer within 5 s");
    reply("late");
    await settle();
    expect(applied).toEqual([]);
    let again = 0;
    await expect(
      calls.slow("tracker.card", "A-1", "tracker.card", async () => again++),
    ).rejects.toThrow("cancelled earlier");
    expect(again).toBe(0);
    expect(await calls.slow("tracker.card", "A-2", "tracker.card", async () => "ok")).toBe("ok");
  });

  test("the tracker stage starts no read when under 10 s of the pass is left", async () => {
    const { TickCalls } = await lib();
    const clock = new FakeClock(0);
    const calls = new TickCalls(clock, { budgetMs: 20_000 });
    clock.advance(11_000);
    await expect(calls.slow("tracker.card", "A-1", "tracker.card", async () => 1)).rejects.toThrow(
      "less than 10 s",
    );
    expect(await calls.slow("tell", "A-1", "tell", async () => 1)).toBe(1);
  });

  test("the allowances are 6 tells and 24 reads, and the 25 s share is used up before the 24th read at 5 s each", async () => {
    const lb = await lib();
    expect(lb.TICK_TELLS_PER_PASS).toBe(6);
    expect(lb.TICK_READS_PER_PASS).toBe(24);
    expect(lb.TICK_SLOW_STAGES_MS).toBe(25_000);
    expect(lb.TICK_SLOW_STAGES_MS).toBeLessThan(lb.TICK_PASS_BUDGET_MS);
    const clock = new FakeClock(0);
    const calls = new lb.TickCalls(clock);
    let started = 0;
    const deferred: string[] = [];
    for (let i = 0; i < 28; i++) {
      const read = calls
        .slow("tracker.card", `R-${i}`, "read", () => {
          started++;
          return never();
        })
        .catch((e: unknown) => messageOf(e));
      await settle();
      clock.advance(5_000);
      const msg = await read;
      if (msg.includes("used their share")) deferred.push(msg);
    }
    expect(started).toBe(5);
    expect(deferred).toHaveLength(23);
    expect(deferred.every((m) => m.includes("used their share"))).toBe(true);
  });

  test("a pass with no waiting lane and fast reads starts 24 of 30 and defers 6", async () => {
    const lb = await lib();
    const calls = new lb.TickCalls(new FakeClock(0));
    let started = 0;
    for (let i = 0; i < 30; i++)
      await calls
        .slow("tracker.card", `R-${i}`, "read", async () => started++)
        .catch(() => undefined);
    expect(started).toBe(24);
    expect(calls.deferred).toEqual(Array.from({ length: 6 }, (_, i) => `R-${24 + i}`));
  });

  test("a waiting lane that read none keeps its read when 23 reads have started", async () => {
    const lb = await lib();
    const calls = new lb.TickCalls(new FakeClock(0));
    calls.lane = "other";
    let started = 0;
    for (let i = 0; i < 23; i++)
      await calls
        .slow("tracker.card", `O-${i}`, "read", async () => started++)
        .catch(() => undefined);
    expect(started).toBe(23);
    // The last pass refused the "wait" lane; it reads none so far in this one.
    calls.waitingLanes = new Set(["wait"]);
    await expect(calls.slow("tracker.card", "O-x", "read", async () => 0)).rejects.toThrow(
      "already started",
    );
    calls.lane = "wait";
    expect(await calls.slow("tracker.card", "W-1", "read", async () => "w1")).toBe("w1");
  });

  test("each slow call reports a timing with card, call and elapsed ms", async () => {
    const { TickCalls } = await lib();
    const clock = new FakeClock(0);
    const calls = new TickCalls(clock);
    const seen: unknown[] = [];
    calls.onTiming = (t) => seen.push(t);
    await calls.slow("tell", "A-1", "tell", async () => {
      clock.advance(120);
    });
    const hung = calls.slow("tracker.card", "A-2", "tracker.card", never).catch(() => {});
    await settle();
    clock.advance(5_000);
    await hung;
    expect(seen).toEqual([
      { card: "A-1", call: "tell", ms: 120 },
      { card: "A-2", call: "tracker.card", ms: 5_000 },
    ]);
  });
});
