/** A tell the per-pass cap defers is a tick.deferral at every stage, never a tick.error. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { TICK_TELLS_PER_PASS, TickCalls } from "../../../src/tick/calls.ts";
import { newTally, recordError, type TickStage } from "../../../src/tick/pass.ts";
import { tempDir } from "../../helpers/tmp.ts";

function rig() {
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const calls = new TickCalls(clock);
  const ctx = { store, tally: newTally(), failed: false };
  const tell = (exit = 0) =>
    calls.slow(
      "tell",
      "A-1",
      "tell",
      async () => ({ exitCode: exit, stdout: "", stderr: "no" }),
      `${Math.random()}`,
    );
  return { store, ctx, tell };
}

/** Sends tells until the cap refuses one; returns that refusal. */
async function refusal(tell: ReturnType<typeof rig>["tell"]): Promise<unknown> {
  for (let i = 0; i < TICK_TELLS_PER_PASS; i++) await tell();
  return tell().then(
    () => {
      throw new Error("the cap did not refuse");
    },
    (e: unknown) => e,
  );
}

describe("a tell deferred by the per-pass cap", () => {
  const stages: readonly TickStage[] = ["card", "escalate", "row", "spawn", "record", "session"];
  for (const stage of stages) {
    test(`is a tick.deferral, not a tick.error, at stage ${stage}`, async () => {
      const { store, ctx, tell } = rig();
      recordError(ctx, "p", "A-1", stage, await refusal(tell));
      expect(store.eventsOfKind("tick.error")).toHaveLength(0);
      expect(store.eventsOfKind("tick.deferral")).toHaveLength(1);
      expect(ctx.tally.errors).toBe(0);
      expect(ctx.failed).toBe(false);
      store.close();
    });
  }

  test("is a tick.deferral when the error object itself is recorded", async () => {
    const { store, ctx, tell } = rig();
    recordError(ctx, "p", null, "card", await refusal(tell));
    expect(store.eventsOfKind("tick.error")).toHaveLength(0);
    expect(store.eventsOfKind("tick.deferral")).toHaveLength(1);
    store.close();
  });

  test("300 deferrals leave the error tally at 0", async () => {
    const { store, ctx, tell } = rig();
    const e = await refusal(tell);
    for (let i = 0; i < 300; i++) recordError(ctx, "p", `A-${i}`, "escalate", e);
    expect(ctx.tally.errors).toBe(0);
    expect(ctx.tally.errorEvents).toBe(0);
    expect(store.eventsOfKind("tick.error")).toHaveLength(0);
    expect(store.eventsOfKind("tick.deferral")).toHaveLength(300);
    store.close();
  });

  test("a real tell failure is still a tick.error", async () => {
    const { store, ctx, tell } = rig();
    const res = await tell(1);
    recordError(ctx, "p", "A-1", "record", `tell em failed (exit ${res.exitCode}): ${res.stderr}`);
    expect(store.eventsOfKind("tick.error")).toHaveLength(1);
    expect(store.eventsOfKind("tick.deferral")).toHaveLength(0);
    expect(ctx.tally.errors).toBe(1);
    store.close();
  });
});
