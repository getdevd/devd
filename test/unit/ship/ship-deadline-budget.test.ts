/**
 * The ship call's shared deadline: a push that takes more than the old 30 s and less than
 * the 90 s budget lands. The git runner is fake and the deadline runs on a fake clock, so
 * no test waits in real time. A push that passes the budget is refused `timed-out`.
 */
import { expect, test } from "bun:test";
import { SHIP_DEADLINE_MS } from "../../../src/ship/ship.ts";

test("the ship budget is 90 s", () => {
  expect(SHIP_DEADLINE_MS).toBe(90_000);
});

test("a push that takes 60 s of the shared budget still lands", async () => {
  // Loaded here: a base without the helper fails by assertion, not by a load error.
  const mod = await import("../../helpers/ship-with-push.ts").catch(() => null);
  expect(mod?.shipWithPush).toBeDefined();
  const { outcome, calls } = (await mod?.shipWithPush(60_000)) ?? { outcome: null, calls: [] };
  expect(outcome).toEqual({ kind: "merged" });
  expect(calls).toContain("push");
});

test("a push past the 90 s budget is refused timed-out", async () => {
  const mod = await import("../../helpers/ship-with-push.ts").catch(() => null);
  expect(mod?.shipWithPush).toBeDefined();
  // The late call is cut after a short real grace wait; the unit guard forbids real timers
  // and the push has ended by then, so the wait needs none: a timer that never fires.
  const real = Reflect.get(globalThis, "setTimeout");
  Reflect.set(globalThis, "setTimeout", () => 0);
  try {
    const res = await mod?.shipWithPush(SHIP_DEADLINE_MS + 1_000);
    expect(res?.outcome.kind).toBe("refused");
    if (res?.outcome.kind === "refused") {
      expect(res.outcome.refusal.code).toBe("timed-out");
      expect(res.outcome.reason).toBe("timed-out: git push did not answer in time");
    }
  } finally {
    Reflect.set(globalThis, "setTimeout", real);
  }
});
