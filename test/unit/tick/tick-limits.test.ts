import { describe, expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { TickCalls, TickDeferred, tickLimits } from "../../../src/tick/calls.ts";

type Tick = NonNullable<Config["tick"]>;
const cfg = (tick: Tick): Pick<Config, "tick"> => ({ tick });
const DEFAULTS = [150000, 24, 6, 30000, 12, 25000, 45000, 10000, 15000];
const order = (c: Pick<Config, "tick">) => {
  const l = tickLimits(c);
  return [
    l.passBudgetMs,
    l.readsPerPass,
    l.tellsPerPass,
    l.groomMs,
    l.groomReads,
    l.slowStagesMs,
    l.rowsBudgetMs,
    l.trackerReserveMs,
    l.stageReserveMs,
  ];
};
const read = (calls: TickCalls, i: number) =>
  calls.slow("tracker.card", `C-${i}`, `read ${i}`, async () => i);
async function reads(calls: TickCalls, n: number): Promise<string> {
  for (let i = 1; i <= n; i++) {
    try {
      await read(calls, i);
    } catch (e) {
      if (e instanceof TickDeferred) return `${i}: ${e.message}`;
      throw e;
    }
  }
  return "";
}

describe("tickLimits", () => {
  test("defaults, then the keys that are set", () => {
    expect(order({})).toEqual(DEFAULTS);
    expect(order(cfg({}))).toEqual(DEFAULTS);
    const set = order(cfg({ reads_per_pass: 30, rows_budget_ms: 120000 }));
    expect(set).toEqual([150000, 30, 6, 30000, 12, 25000, 120000, 10000, 15000]);
  });

  test("the read cap follows the config", async () => {
    const more = new TickCalls(new FakeClock(0), {
      limits: tickLimits(cfg({ reads_per_pass: 30 })),
    });
    expect(await reads(more, 40)).toContain("31: read 31: the pass already started 30 reads");
    const def = new TickCalls(new FakeClock(0), { limits: tickLimits(cfg({})) });
    expect(await reads(def, 40)).toContain("25: read 25: the pass already started 24 reads");
  });
});

describe("each key changes its own limit", () => {
  const mk = (tick: Tick, clock = new FakeClock(0)) => ({
    clock,
    calls: new TickCalls(clock, { limits: tickLimits(cfg(tick)) }),
  });

  test("tells_per_pass", async () => {
    const { calls } = mk({ tells_per_pass: 2 });
    const tell = (i: number) => calls.slow("tell", `T-${i}`, `tell ${i}`, async () => i);
    await tell(1);
    await tell(2);
    await expect(tell(3)).rejects.toThrow("already started 2 tells");
    const other = mk({ reads_per_pass: 2 }).calls;
    for (let i = 1; i <= 6; i++) await other.slow("tell", `T-${i}`, "t", async () => i);
  });

  test("rows_budget_ms and stage_reserve_ms", async () => {
    const { clock, calls } = mk({ rows_budget_ms: 20000, stage_reserve_ms: 20000 });
    calls.holdBack(calls.limits.stageReserveMs);
    clock.advance(19_999);
    expect(calls.ended()).toBe(false);
    clock.advance(1);
    expect(calls.ended()).toBe(true);
    // A call may use the pass time minus the held-back reserve: 150 s - 20 s = 130 s, not 135 s.
    const cases: [Tick, number][] = [
      [{ stage_reserve_ms: 20000 }, 130],
      [{}, 135],
    ];
    for (const [tick, secs] of cases) {
      const w = mk(tick);
      w.calls.holdBack(w.calls.limits.stageReserveMs);
      const never = w.calls.call("never", () => new Promise<never>(() => {}), 1_000_000);
      const seen = never.then(
        () => "",
        (e: unknown) => (e instanceof Error ? e.message : ""),
      );
      w.clock.advance(secs * 1000);
      expect(await seen).toContain(`no answer within ${secs} s`);
    }
  });

  test("groom_reads and groom_ms", async () => {
    const { clock, calls } = mk({ groom_reads: 3, groom_ms: 5000 });
    const { groomMs, groomReads } = calls.limits;
    expect(await calls.withOwnShare(groomMs, groomReads, () => reads(calls, 10))).toContain(
      "4: read 4: the pass already started 3 reads",
    );
    await calls.withOwnShare(groomMs, groomReads, async () => {
      clock.advance(4_999);
      expect(calls.ended()).toBe(false);
      clock.advance(1);
      expect(calls.ended()).toBe(true);
    });
  });

  test("tracker_reserve_ms", async () => {
    const { clock, calls } = mk({ tracker_reserve_ms: 40000 });
    clock.advance(150000 - 39000);
    await expect(read(calls, 1)).rejects.toThrow("less than 40 s");
    const def = mk({});
    def.clock.advance(150000 - 39000);
    await read(def.calls, 1);
  });

  test("slow_stages_ms", async () => {
    const { clock, calls } = mk({ slow_stages_ms: 8000 });
    // A call starts only while the share holds the 5 s call cap: 8 s allows two 3 s calls.
    await calls.slow("tell", "T-1", "t1", async () => {
      clock.advance(3_000);
    });
    await calls.slow("tell", "T-2", "t2", async () => {
      clock.advance(3_000);
    });
    await expect(calls.slow("tell", "T-3", "t3", async () => 1)).rejects.toThrow(
      "used their share",
    );
  });

  test("pass_budget_ms", () => {
    const { clock, calls } = mk({ pass_budget_ms: 60000 });
    clock.advance(59_999);
    expect(calls.expired()).toBe(false);
    clock.advance(1);
    expect(calls.expired()).toBe(true);
  });
});
