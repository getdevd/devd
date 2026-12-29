import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("a call cut by the pass budget", () => {
  test("names the time left in the pass and the slowest earlier calls on tick.error", async () => {
    const calls = await import("../../../src/tick/calls.ts").catch(() => null);
    const passMod = await import("../../../src/tick/pass.ts").catch(() => null);
    expect(calls?.TickCalls).toBeDefined();
    if (calls === null || passMod === null) throw new Error("missing modules");
    const run = async (earlier: number[]) => {
      const clock = new FakeClock(0);
      const t = new calls.TickCalls(clock, { budgetMs: 150_000 });
      for (const [i, s] of earlier.entries()) {
        const p = t.call(
          `c${i + 1}`,
          () => new Promise<void>((resolve) => clock.timer(s * 1000, resolve)),
          60_000,
        );
        await turn();
        clock.advance(s * 1000);
        await p;
      }
      // Idle time between calls leaves 50 s of the 150 s pass.
      clock.advance(100_000 - clock.now());
      const late = t.call("late", () => new Promise<never>(() => {}), 60_000);
      late.catch(() => undefined);
      await turn();
      clock.advance(50_000);
      const dir = tempDir();
      const opened = Store.open(join(dir, "s.db"), clock);
      if (!opened.ok) throw new Error(opened.error.kind);
      const store = opened.value;
      const failure = await late.catch((e) => e);
      passMod.recordError(
        { failed: false, tally: passMod.newTally(), store },
        "p",
        null,
        "row",
        failure,
      );
      return String(store.eventsOfKind("tick.error")[0]?.data.error);
    };
    const four = await run([40, 30, 20, 10]);
    expect(four).toContain("time left in the pass");
    const i1 = four.indexOf("c1 40000 ms");
    const i2 = four.indexOf("c2 30000 ms");
    const i3 = four.indexOf("c3 20000 ms");
    expect(i1).toBeGreaterThan(-1);
    expect(i2).toBeGreaterThan(i1);
    expect(i3).toBeGreaterThan(i2);
    expect(four).not.toContain("10000 ms");
    const one = await run([40]);
    expect(one).toContain("c1 40000 ms");
    expect(one).not.toContain("c2");
    const none = await run([]);
    expect(none).toContain("time left in the pass");
    expect(none).not.toContain("slowest");
  });

  test("a call that asked for the rest of the pass is cut by the pass", async () => {
    const calls = await import("../../../src/tick/calls.ts").catch(() => null);
    expect(calls?.TickCalls).toBeDefined();
    if (calls === null) throw new Error("missing module");
    const clock = new FakeClock(0);
    const t = new calls.TickCalls(clock, { budgetMs: 150_000 });
    // An earlier call that hit its own limit used the most time and is still named.
    const slow = t.call("slow", () => new Promise<never>(() => {}), 60_000);
    slow.catch(() => undefined);
    await turn();
    clock.advance(60_000);
    await slow.catch(() => undefined);
    const rest = t.call("spawn", () => new Promise<never>(() => {}), t.remainingMs());
    rest.catch(() => undefined);
    await turn();
    clock.advance(90_000);
    const e = await rest.catch((x) => x);
    const text = e instanceof Error ? e.message : "";
    expect(text).toContain("time left in the pass");
    expect(text).toContain("slow 60000 ms");
  });

  test("a call cut by its own limit keeps the old text on tick.error", async () => {
    const calls = await import("../../../src/tick/calls.ts").catch(() => null);
    const passMod = await import("../../../src/tick/pass.ts").catch(() => null);
    expect(calls?.TickCalls).toBeDefined();
    if (calls === null || passMod === null) throw new Error("missing module");
    const clock = new FakeClock(0);
    const t = new calls.TickCalls(clock, { budgetMs: 150_000 });
    const p = t.call("scan", () => new Promise<never>(() => {}), 30_000);
    p.catch(() => undefined);
    await turn();
    clock.advance(30_000);
    const failure = await p.catch((x) => x);
    const opened = Store.open(join(tempDir(), "s.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    passMod.recordError(
      { failed: false, tally: passMod.newTally(), store: opened.value },
      "p",
      null,
      "row",
      failure,
    );
    expect(opened.value.eventsOfKind("tick.error")[0]?.data.error).toBe(
      "scan: no answer within 30 s; cancelled",
    );
  });
});
