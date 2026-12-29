import { describe, expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { followShip } from "../../../src/ship/follow.ts";
import { type ShipCode, type ShipOutcome, shipRefusal } from "../../../src/ship/ship.ts";

const refused = (code: ShipCode, detail: string): ShipOutcome => {
  const refusal = shipRefusal(code, detail, "A-1");
  return { kind: "refused", reason: `${code}: ${detail}`, refusal };
};

const pending = (...waiting: string[]): ShipOutcome => ({ kind: "ci-pending", waiting });

function steps(outcomes: ShipOutcome[], repeatLast = false) {
  let calls = 0;
  const step = () => {
    const at = repeatLast ? Math.min(calls, outcomes.length - 1) : calls;
    calls++;
    const next = outcomes[at];
    if (next === undefined) throw new Error("no more steps");
    return Promise.resolve(next);
  };
  return { step, calls: () => calls };
}

describe("followShip", () => {
  test("pr-open, ci-pending twice, merged: four steps and two 15 s waits", async () => {
    const clock = new FakeClock(0);
    const s = steps([
      { kind: "pr-open", url: "u" },
      pending("build"),
      pending("build"),
      { kind: "merged" },
    ]);
    expect(await followShip(s.step, clock)).toEqual({ kind: "merged" });
    expect(s.calls()).toBe(4);
    expect(clock.now()).toBe(30_000);
  });

  test("refused and rebased stop at once", async () => {
    const stops: ShipOutcome[] = [refused("git-failed", "y"), { kind: "rebased" }];
    for (const outcome of stops) {
      const s = steps([pending("build"), outcome]);
      expect(await followShip(s.step, new FakeClock(0))).toEqual(outcome);
      expect(s.calls()).toBe(2);
    }
  });

  test("the same ci-pending for 20 minutes stops with ci-pending", async () => {
    const clock = new FakeClock(0);
    const s = steps([pending("build")], true);
    expect(await followShip(s.step, clock)).toEqual(pending("build"));
    expect(clock.now()).toBe(20 * 60_000);
  });

  test("a changed ci-pending restarts the 20 minutes", async () => {
    const clock = new FakeClock(0);
    const changing = [...Array(60).fill(pending("build")), ...Array(60).fill(pending("test"))];
    const s = steps([...changing, { kind: "merged" }]);
    expect(await followShip(s.step, clock)).toEqual({ kind: "merged" });
    // Past the first 20 minutes: only a timer restarted by the change lets it go on.
    expect(clock.now()).toBeGreaterThan(20 * 60_000);
  });

  describe("a timed-out refusal", () => {
    const timedOut: ShipOutcome = refused("timed-out", "the code host's merge");
    const merged: ShipOutcome = { kind: "merged" };

    /** Runs followShip and records every sleep the clock was asked for. */
    async function run(outcomes: ShipOutcome[], repeatLast = false) {
      const clock = new FakeClock(0);
      const slept: number[] = [];
      const sleep = clock.sleep.bind(clock);
      clock.sleep = (ms) => {
        slept.push(ms);
        return sleep(ms);
      };
      const s = steps(outcomes, repeatLast);
      const outcome = await followShip(s.step, clock);
      return { outcome, slept, calls: s.calls() };
    }

    test("once, then merged: one 60 s wait", async () => {
      const r = await run([timedOut, merged]);
      expect(r).toEqual({ outcome: merged, slept: [60_000], calls: 2 });
    });

    test("twice, then merged: waits of 60 s then 120 s", async () => {
      const r = await run([timedOut, timedOut, merged]);
      expect(r).toEqual({ outcome: merged, slept: [60_000, 120_000], calls: 3 });
    });

    test("a ci-pending in between restarts the count", async () => {
      const r = await run([timedOut, pending("build"), timedOut, timedOut, merged]);
      expect(r).toEqual({ outcome: merged, slept: [60_000, 15_000, 60_000, 120_000], calls: 5 });
    });

    test("always: three calls, 60 s then 120 s, returns the refusal", async () => {
      const r = await run([timedOut], true);
      expect(r).toEqual({ outcome: timedOut, slept: [60_000, 120_000], calls: 3 });
    });

    test("any other refusal stops at once, without a wait", async () => {
      const refusedOutcome = refused("private-reference", "x");
      const r = await run([refusedOutcome, merged]);
      expect(r).toEqual({ outcome: refusedOutcome, slept: [], calls: 1 });
    });
  });
});
