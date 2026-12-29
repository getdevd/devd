import { expect, test } from "bun:test";
import { currentCallScope, inCallScope } from "../../../src/core/call-scope.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Connection } from "../../../src/core/config.ts";
import { linearTrackerLogging } from "../../../src/trackers/linear.ts";

const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "MOX",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
};

test("a direct Linear read cancels an unresponsive transport on its injected-clock deadline", async () => {
  const clock = new FakeClock();
  let signal: AbortSignal | undefined;
  let release: ((error: Error) => void) | undefined;
  let settled = false;
  const tracker = linearTrackerLogging(undefined, clock, () => {
    signal = currentCallScope()?.signal;
    return new Promise((_resolve, reject) => {
      release = reject;
      signal?.addEventListener("abort", () => reject(new Error("transport cancelled")), {
        once: true,
      });
    });
  })("proof", connection, "dummy-key");
  const pending = tracker.states().finally(() => {
    settled = true;
  });
  try {
    expect(signal).toBeDefined();
    clock.advance(29_999);
    expect(signal?.aborted).toBe(false);
    expect(settled).toBe(false);
    clock.advance(1);
    const result = await pending;
    expect(signal?.aborted).toBe(true);
    expect(result.ok).toBe(false);
    if (!result.ok)
      expect(result.error).toMatchObject({
        kind: "request-failed",
        detail: "Linear request timed out after 30000 ms",
      });
    expect(clock.pendingTimers()).toBe(0);
  } finally {
    release?.(new Error("probe cleanup"));
    await pending;
  }
});

test("parent cancellation still cancels the request and removes its deadline", async () => {
  const clock = new FakeClock();
  const parent = new AbortController();
  let signal: AbortSignal | undefined;
  const tracker = linearTrackerLogging(undefined, clock, () => {
    signal = currentCallScope()?.signal;
    expect(currentCallScope()?.label).toBe("parent-call");
    return new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new Error("parent cancelled")), {
        once: true,
      });
    });
  })("proof", connection, "dummy-key");
  const pending = inCallScope({ signal: parent.signal, label: "parent-call", limitMs: 1000 }, () =>
    tracker.states(),
  );
  parent.abort();
  const result = await pending;
  expect(signal?.aborted).toBe(true);
  expect(result).toEqual({
    ok: false,
    error: { kind: "request-failed", detail: "parent cancelled" },
  });
  expect(clock.pendingTimers()).toBe(0);
});

test("a completed read removes its deadline without aborting the transport", async () => {
  const clock = new FakeClock();
  let signal: AbortSignal | undefined;
  const tracker = linearTrackerLogging(undefined, clock, async () => {
    signal = currentCallScope()?.signal;
    return { teams: { nodes: [{ states: { nodes: [] } }] } };
  })("proof", connection, "dummy-key");
  expect(await tracker.states()).toEqual({ ok: true, value: [] });
  expect(clock.pendingTimers()).toBe(0);
  clock.advance(30_000);
  expect(signal?.aborted).toBe(false);
});
