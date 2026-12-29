/** A step that only puts a slow call off to the next pass is never held for it. */
import { describe, expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { TickCallError } from "../../../src/tick/calls.ts";
import { heldStep, recordError } from "../../../src/tick/pass.ts";
import { fileStore, tickCtx } from "../../helpers/send-sites/tick-kit.ts";

function world() {
  const clock = new FakeClock(1_700_000_000_000);
  const store = fileStore(clock);
  const ctx = tickCtx(store, clock);
  /** One pass of a step that throws `failure`; the caller's handler records it as the pass does. */
  let runs = 0;
  const pass = (failure: Error) =>
    heldStep(
      ctx,
      "stopWaiting",
      "p",
      async () => {
        runs++;
        throw failure;
      },
      (e) => recordError(ctx, "p", null, "stop", e),
    );
  return { store, pass, runs: () => runs };
}

const slow = () => new TickCallError("the stop runs on", true);
const broken = () => new TickCallError("the stop failed", false);

describe("a deferral is not a failed run", () => {
  test("five deferrals in a row run the step each time and never hold it", async () => {
    const w = world();
    for (let i = 0; i < 5; i++) await w.pass(slow());
    expect(w.runs()).toBe(5);
    expect(w.store.eventsOfKind("tick.step-held")).toHaveLength(0);
    expect(w.store.eventsOfKind("tick.deferral")).toHaveLength(5);
  });

  test("three failures that are no deferral hold the step", async () => {
    const w = world();
    for (let i = 0; i < 3; i++) await w.pass(broken());
    expect(w.store.eventsOfKind("tick.step-held")).toHaveLength(1);
    expect(w.store.eventsOfKind("tick.deferral")).toHaveLength(0);
  });

  test("a deferral between failures does not reset the count", async () => {
    const w = world();
    await w.pass(broken());
    await w.pass(broken());
    await w.pass(slow());
    expect(w.store.eventsOfKind("tick.step-held")).toHaveLength(0);
    await w.pass(broken());
    expect(w.store.eventsOfKind("tick.step-held")).toHaveLength(1);
  });
});
