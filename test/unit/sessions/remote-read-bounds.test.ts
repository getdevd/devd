import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import { workerClient } from "../../../src/remote/worker.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import * as lifecycle from "../../../src/sessions/lifecycle.ts";
import * as remoteRunner from "../../../src/sessions/remote-runner.ts";
import type { SessionRef } from "../../../src/sessions/runner.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SEC = 1000;
type PowerRead = Awaited<
  ReturnType<ReturnType<NonNullable<LifecycleDeps["reach"]>["begin"]>["read"]>
>;
const RUNNING: PowerRead = { state: "running", ip: null, source: "none" };
const { refreshSessions } = lifecycle;
// The limits are read from the namespace so a base without them fails by assertion, not at load.
const limits: { REMOTE_READ_MS?: number; USAGE_TOTAL_MS?: number } = lifecycle;
const REMOTE_READ_MS = limits.REMOTE_READ_MS ?? Number.NaN;
const USAGE_TOTAL_MS = limits.USAGE_TOTAL_MS ?? Number.NaN;
const limitsExist = () => {
  expect(Number.isFinite(REMOTE_READ_MS)).toBe(true);
  expect(Number.isFinite(USAGE_TOTAL_MS)).toBe(true);
};

/** A runner whose usage read starts, is counted, and never answers. */
class Hanging extends StubRunner {
  reads: string[] = [];
  limits: (number | undefined)[] = [];
  override async usage(
    s?: SessionRef,
    opts?: { timeoutMs?: number },
  ): ReturnType<StubRunner["usage"]> {
    this.reads.push(s?.sessionId ?? "");
    this.limits.push(opts?.timeoutMs);
    return new Promise(() => {});
  }
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
};

function world(machines: string[], stopped: string[] = []) {
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const runners = new Map(machines.map((m) => [m, new Hanging()]));
  machines.forEach((machine, n) => {
    store.insertSession({
      session_id: `g${n}`,
      name: `eng:g${n}`,
      role: "engineer",
      card_id: `g${n}`,
      project: "p",
      machine,
      runtime: "claude",
      handle: `g${n}`,
      cwd: "/w",
      status: "gone",
      started_at: clock.now() - 1000,
    });
  });
  for (const m of stopped)
    store.setMachinePower({ machine: m, state: "stopped", changed_at: 1, idle_polls: 0 });
  const deps: LifecycleDeps = {
    store,
    runner: new Hanging(),
    runnerFor: (m) => runners.get(m) ?? new Hanging(),
    machines: { hq: { slots: 4 } },
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
    recoverSessions: false,
    usageShareMs: USAGE_TOTAL_MS,
  };
  const runner = (m: string) => runners.get(m) ?? new Hanging();
  const limitsOf = (m: string) => runners.get(m)?.limits ?? [];
  const reads = () => machines.flatMap((m) => runners.get(m)?.reads ?? []);
  return { clock, store, deps, reads, limitsOf, runner };
}

describe("remote reads of a poll pass are bounded", () => {
  test("the named limits are within the card's bounds", () => {
    expect(REMOTE_READ_MS).toBeLessThanOrEqual(5 * SEC);
    expect(USAGE_TOTAL_MS).toBeGreaterThan(REMOTE_READ_MS);
  });

  test("a read that never answers is cut at the read limit", async () => {
    limitsExist();
    const w = world(["m1", "m2"]);
    let ended = false;
    void refreshSessions(w.deps).then(() => {
      ended = true;
    });
    await flush();
    expect(w.reads()).toEqual(["g0"]);
    w.clock.advance(REMOTE_READ_MS - 1);
    await flush();
    expect(ended).toBe(false);
    w.clock.advance(1);
    await flush();
    // The first machine failed, so the second is read next.
    expect(w.reads()).toEqual(["g0", "g1"]);
  });

  test("with many slow machines the reads end at the total deadline", async () => {
    const names = Array.from({ length: 30 }, (_, n) => `m${n}`);
    limitsExist();
    const w = world(names);
    const start = w.clock.now();
    let ended = false;
    void refreshSessions(w.deps).then(() => {
      ended = true;
    });
    for (let i = 0; i < 40 && !ended; i++) {
      await flush();
      w.clock.advance(SEC);
    }
    await flush();
    expect(ended).toBe(true);
    // Thirty reads of 5 s would need 150 s, more than the 95 s tick budget. The pass ends
    // at 30 s, the total the card allows, after six reads.
    expect(w.clock.now() - start).toBeLessThanOrEqual(31_000);
    expect(w.reads().length).toBe(6);
  });

  test("a machine recorded stopped gets no usage read, though it has no running row", async () => {
    limitsExist();
    const w = world(["m1", "m2"], ["m1"]);
    let ended = false;
    void refreshSessions(w.deps).then(() => {
      ended = true;
    });
    await flush();
    expect(w.reads()).toEqual(["g1"]);
    w.clock.advance(REMOTE_READ_MS);
    await flush();
    expect(ended).toBe(true);
    expect(w.reads()).toEqual(["g1"]);
  });

  test("a machine whose power read says stopped gets no usage read", async () => {
    limitsExist();
    const w = world(["m1"]);
    w.deps = {
      ...w.deps,
      reach: {
        begin: () => ({ read: async () => ({ state: "stopped", ip: null, source: "none" }) }),
      },
    };
    const res = await refreshSessions(w.deps);
    expect(res.ok).toBe(true);
    expect(w.reads()).toEqual([]);
  });

  test("a power read that never answers marks the machine failed and starts no usage read", async () => {
    limitsExist();
    const w = world(["m1", "m2"]);
    w.deps = {
      ...w.deps,
      reach: {
        begin: () => ({
          read: (m: string) =>
            m === "m1" ? new Promise<never>(() => {}) : Promise.resolve(RUNNING),
        }),
      },
    };
    let ended = false;
    void refreshSessions(w.deps).then(() => {
      ended = true;
    });
    await flush();
    expect(w.reads()).toEqual([]);
    w.clock.advance(5 * SEC);
    await flush();
    // m1 was cut at 5 s and skipped; m2 is read next.
    expect(w.reads()).toEqual(["g1"]);
    w.clock.advance(5 * SEC);
    await flush();
    expect(ended).toBe(true);
    expect(w.reads()).toEqual(["g1"]);
  });

  test("a power read that uses the rest of the total starts no usage read after it", async () => {
    limitsExist();
    const names = ["m0", "m1", "m2", "m3", "m4", "m5"];
    const w = world(names);
    w.deps = {
      ...w.deps,
      reach: {
        begin: () => ({
          read: (m: string) =>
            m === "m5" ? new Promise<never>(() => {}) : Promise.resolve(RUNNING),
        }),
      },
    };
    const start = w.clock.now();
    let ended = false;
    void refreshSessions(w.deps).then(() => {
      ended = true;
    });
    for (let i = 0; i < 60 && !ended; i++) {
      await flush();
      w.clock.advance(SEC);
    }
    await flush();
    expect(ended).toBe(true);
    // Five usage reads of 5 s use 25 s; the power read of m5 gets the last 5 s.
    expect(w.clock.now() - start).toBeLessThanOrEqual(31_000);
    expect(w.reads()).toEqual(["g0", "g1", "g2", "g3", "g4"]);
  });

  test("a late usage call starts no bucket call", async () => {
    limitsExist();
    const w = world(["m1"]);
    const late = w.runner("m1");
    const calls: string[] = [];
    late.usage = async () => {
      calls.push("usage");
      await new Promise<void>((r) => w.clock.timer(REMOTE_READ_MS + 1, r));
      return ok(null);
    };
    late.buckets = async () => {
      calls.push("buckets");
      return ok(null);
    };
    void refreshSessions(w.deps);
    for (let i = 0; i < 4; i++) {
      await flush();
      w.clock.advance(REMOTE_READ_MS);
    }
    await flush();
    expect(calls).toEqual(["usage"]);
  });

  test("the limit reaches the transport call of the remote runner for usage and buckets", async () => {
    limitsExist();
    const seen: { verb: string | undefined; timeoutMs: number }[] = [];
    const transport: Transport = {
      exec: async (_machine, argv, opts) => {
        seen.push({ verb: argv[2], timeoutMs: opts.timeoutMs });
        return err({ kind: "timeout", timeoutMs: opts.timeoutMs });
      },
    };
    const runner = remoteRunner.runnerFor("m1", workerClient(transport), new StubRunner());
    const usageMs = REMOTE_READ_MS - 2 * SEC;
    const bucketsMs = REMOTE_READ_MS - 3 * SEC;
    const ref = { sessionId: "g0", name: "eng:g0", runtime: "claude", handle: "g0" };
    const usage = await runner.usage(ref, { timeoutMs: usageMs });
    const buckets = await runner.buckets(ref, { timeoutMs: bucketsMs });
    // The transport owns the ssh child and kills it at the time it is given.
    expect(seen).toEqual([
      { verb: "usage", timeoutMs: usageMs },
      { verb: "buckets", timeoutMs: bucketsMs },
    ]);
    expect(usage.ok).toBe(false);
    expect(buckets.ok).toBe(false);
  });
});
