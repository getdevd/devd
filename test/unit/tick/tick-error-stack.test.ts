import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { newTally, recordError, type TickCtx } from "../../../src/tick/pass.ts";
import { tempDir } from "../../helpers/tmp.ts";

function world() {
  const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(1_800_000_000_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const ctx: Pick<TickCtx, "failed" | "tally" | "store"> = {
    store,
    tally: newTally(),
    failed: false,
  };
  const events = () => store.eventsOfKind("tick.error");
  return { ctx, store, events };
}

function deep(depth: number): Error {
  if (depth === 0) return new Error("x");
  return deep(depth - 1);
}

test("an Error stores its message and at most 12 stack lines naming this file", () => {
  const { ctx, events } = world();
  recordError(ctx, "p", null, "row", deep(30));
  const [event] = events();
  expect(events()).toHaveLength(1);
  expect(event?.data.error).toBe("x");
  const stack = String(event?.data.stack);
  expect(stack.split("\n").length).toBeLessThanOrEqual(12);
  expect(stack).toContain("tick-error-stack.test.ts");
});

test("a thrown string stores no stack field", () => {
  const { ctx, events } = world();
  recordError(ctx, "p", null, "row", "x");
  expect(events()).toHaveLength(1);
  expect(events()[0]?.data.error).toBe("x");
  expect("stack" in (events()[0]?.data ?? {})).toBe(false);
});

test("the same error in three passes is one observation per pass; the stack is not deduped on", () => {
  const { ctx, store } = world();
  for (let i = 0; i < 3; i++) {
    store.beginPass("p");
    recordError(ctx, "p", "A-1", "card", deep(i + 1));
    expect(store.cardFailureStreak("A-1", "card")).toBe(i + 1);
  }
  expect(store.cardFailureError("A-1", "card")).toBe("x");
  expect(store.eventsOfKind("tick.error")).toHaveLength(3);
});
