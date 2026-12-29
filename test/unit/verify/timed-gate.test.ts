import { describe, expect, test } from "bun:test";
import { currentCallScope } from "../../../src/core/call-scope.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Lock, LockError } from "../../../src/core/locks.ts";
import { err, ok } from "../../../src/core/result.ts";

const policy = await import("../../../src/verify/timed-gate.ts").catch(() => null);
function loaded() {
  expect(policy).not.toBeNull();
  if (policy === null) throw new Error("timed repo gate is missing");
  return policy;
}

function fixture(waitMs = 0) {
  const clock = new FakeClock();
  const events: string[] = [];
  let notices = 0;
  const lock: Lock = {
    path: "gate",
    reclaimed: false,
    owns: () => true,
    release: () => {
      events.push("release");
    },
  };
  return {
    clock,
    events,
    notices: () => notices,
    options: {
      clock,
      limitMs: loaded().gateLimitMs(100),
      acquire: async () => {
        clock.advance(waitMs);
        return ok(lock);
      },
      notice: (line: string) => {
        events.push(line.trim());
      },
      onTimeout: async () => {
        notices++;
      },
    },
  };
}

describe("timed repo gate", () => {
  test("overdue holder is killed and reaped before its lock is released", async () => {
    const f = fixture();
    const result = await loaded().timedGate(
      f.options,
      async () => {
        const signal = currentCallScope()?.signal;
        if (signal === undefined) throw new Error("no holder scope");
        signal.addEventListener("abort", () => f.events.push("kill"));
        f.clock.advance(150);
        expect(signal.aborted).toBe(true);
        expect(f.events).not.toContain("release");
        f.events.push("reaped");
        return "stopped";
      },
      async (value) => value,
    );
    expect(result.ok && result.expired).toBe(true);
    expect(f.events.slice(-3)).toEqual(["kill", "reaped", "release"]);
    expect(f.events[0]).toContain("exceeded 150 ms");
    expect(f.clock.pendingTimers()).toBe(0);
  });

  test("holder limit is 1.5 times the configured budget, rounded up", () => {
    const { gateLimitMs, gateKey } = loaded();
    expect(gateLimitMs.length).toBe(1);
    expect([40, 200, 800, 1001].map((ms) => gateLimitMs(ms))).toEqual([60, 300, 1200, 1502]);
    expect(gateKey("https://example/repo.git", "/clone-a")).toBe(
      gateKey("https://example/repo", "/clone-b"),
    );
    // One gate per machine: other repos share it.
    expect(gateKey("git@github.com:a/one.git", "/x/one")).toBe(
      gateKey("https://example.com/b/two", "/y/two"),
    );
  });

  test("a bounded waiter emits one EM notice and never starts work", async () => {
    const f = fixture();
    const held: LockError = {
      kind: "held",
      path: "gate",
      holderPid: 1,
      holderLabel: "MOX-1",
      holderSinceMs: 0,
      waitedMs: 1200,
    };
    let started = false;
    const result = await loaded().timedGate(
      {
        ...f.options,
        acquire: async () => {
          f.clock.advance(1200);
          return err(held);
        },
      },
      async () => {
        started = true;
      },
      async (value) => value,
    );
    expect(result).toEqual({ ok: false, error: held });
    expect(f.notices()).toBe(1);
    expect(started).toBe(false);
    expect(f.events).toEqual([]);
    expect(f.clock.pendingTimers()).toBe(0);
  });

  test("lock waiting is excluded from the holder deadline", async () => {
    const f = fixture(1000);
    const result = await loaded().timedGate(
      f.options,
      async () => {
        f.clock.advance(149);
        expect(currentCallScope()?.signal.aborted).toBe(false);
      },
      async (value) => value,
    );
    expect(result.ok && result.waitMs).toBe(1000);
    expect(result.ok && result.expired).toBe(false);
    expect(f.events).toEqual(["release"]);
    expect(f.clock.pendingTimers()).toBe(0);
  });

  test("settles its receipt before releasing; errors also release and cancel", async () => {
    const f = fixture();
    await loaded().timedGate(
      f.options,
      async () => 42,
      async (value) => {
        expect(f.events).toEqual([]);
        return value;
      },
    );
    expect(f.events).toEqual(["release"]);
    const g = fixture();
    await expect(
      loaded().timedGate(
        g.options,
        async () => {
          throw new Error("failed");
        },
        async (value) => value,
      ),
    ).rejects.toThrow("failed");
    expect(g.events).toEqual(["release"]);
    expect(g.clock.pendingTimers()).toBe(0);
  });
});

test("admission wait is excluded even while it is longer than the entire holder limit", async () => {
  const { timedGate } = loaded();
  const f = fixture();
  let admitting = true;
  const result = await timedGate(
    {
      ...f.options,
      excludedMs: () => (admitting ? f.clock.now() : 1000),
    },
    async () => {
      f.clock.advance(1000);
      expect(currentCallScope()?.signal.aborted).toBe(false);
      admitting = false;
      f.clock.advance(149);
      expect(currentCallScope()?.signal.aborted).toBe(false);
    },
    async (value) => value,
  );
  expect(result.ok && result.expired).toBe(false);
  expect(f.events).toEqual(["release"]);
});
