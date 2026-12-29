import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import * as pass from "../../../src/tick/pass.ts";
import { tempDir } from "../../helpers/tmp.ts";

const STEP_BUDGET_MS = 30_000;

function budgeted(...args: Parameters<typeof pass.budgeted>): Promise<void> {
  expect(typeof pass.budgeted).toBe("function");
  return pass.budgeted(...args);
}

function world() {
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  return { clock, store, ctx: { store, life: { clock } } };
}

describe("budgeted", () => {
  test("a step that awaits past the budget is left behind and one event names it", async () => {
    const { clock, store, ctx } = world();
    const never = new Promise<void>(() => {});
    const run = budgeted(ctx, "retro", () => never);
    clock.advance(STEP_BUDGET_MS);
    await run;
    const [e] = store.eventsOfKind("tick.step-timeout");
    expect(store.eventsOfKind("tick.step-timeout")).toHaveLength(1);
    expect(e?.data.step).toBe("retro");
    store.close();
  });

  test("a step inside the budget writes no event, and the next step still runs", async () => {
    const { store, ctx } = world();
    let ran = 0;
    await budgeted(ctx, "a", () => {
      ran += 1;
    });
    await budgeted(ctx, "b", async () => {
      ran += 1;
    });
    expect(ran).toBe(2);
    expect(store.eventsOfKind("tick.step-timeout")).toHaveLength(0);
    store.close();
  });

  test("a sync step that returns late is recorded; a throw reaches the caller", async () => {
    const { clock, store, ctx } = world();
    await budgeted(ctx, "slow", () => {
      clock.advance(STEP_BUDGET_MS + 1);
    });
    expect(store.eventsOfKind("tick.step-timeout")).toHaveLength(1);
    // A step that overran is skipped by the passes that follow, and runs again after the backoff.
    let reran = 0;
    await budgeted(ctx, "slow", () => {
      reran += 1;
    });
    expect(reran).toBe(0);
    clock.advance(61 * 60 * 1000);
    await budgeted(ctx, "slow", () => {
      reran += 1;
    });
    expect(reran).toBe(1);
    await expect(
      budgeted(ctx, "bad", () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(store.eventsOfKind("tick.step-timeout")).toHaveLength(1);
    store.close();
  });
});
