import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import type { PassResult } from "../../../src/cli/tick.ts";
import * as tick from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import * as sweep from "../../../src/machines/sweep.ts";
import type { ProviderFactory } from "../../../src/machines/types.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeProviders } from "../../helpers/fake-provider.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { cleanOutsideRead, routedTransport } from "../../helpers/fake-worker.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const T = 100 * 24 * 60 * 60_000;
const SEC = 1000;
const RAN: PassResult = { kind: "ran", failed: false };

afterEach(() => {
  mock.restore();
});

const CONFIG = {
  claude_model: "m",
  sweep: { idle_minutes: 1 },
  machines: {
    vm: {
      slots: 1,
      ssh: { host: "vm.tail.net", user: "dev", key: "/keys/id" },
      provider: { kind: "gce", project: "p", zone: "z", instance: "vm1", account: "a@b.c" },
    },
  },
};

function setup() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(CONFIG));
  const dbPath = join(home, ".devd", "devd.db");
  const s = Store.open(dbPath, new FakeClock(T));
  if (!s.ok) throw new Error(s.error.kind);
  s.value.setMachinePower({
    machine: "vm",
    state: "running",
    changed_at: 0,
    idle_polls: 15,
    idle_since: 0,
  });
  s.value.close();
  const providers = fakeProviders({ vm1: "running" });
  const transport = routedTransport((c) =>
    ran(
      0,
      c.argv[2] === "login"
        ? '{"logged_in":true}'
        : (cleanOutsideRead(c.argv) ??
            '{"result":"ok","sessions":[],"foreign":[],"load1":0.1,"cores":4}'),
    ),
  );
  const clock = new FakeClock(T);
  const { factory } = fakeFactory({});
  const deps: CliDeps = {
    clock,
    env: { HOME: home },
    cwd: "/nonexistent",
    out: () => {},
    err: () => {},
    which: (c) => (c === "claude" ? "/bin/claude" : null),
    probe: fakeProbe(),
    tracker: factory,
    reviewer: () => {
      throw new Error("a poll never reaches a reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => new StubRunner(),
    git: gitRunner,
    codeHost: () => {
      throw new Error("a poll never ships");
    },
    readStdin: async () => "",
    providers: providers.factory,
    transport,
  };
  const events = (kind: string) => {
    const r = Store.open(dbPath, new FakeClock(T));
    if (!r.ok) throw new Error(r.error.kind);
    try {
      return r.value.eventsOfKind(kind).length;
    } finally {
      r.value.close();
    }
  };
  const stops = () => providers.calls.filter((c) => c.method === "stop").length;
  return { deps, clock, events, stops, providers };
}

/** Lets pending promise callbacks run. */
const flush = () => new Promise<void>((r) => setImmediate(r));
const settle = async () => {
  for (let i = 0; i < 50; i++) await Promise.resolve();
};

describe("devd poll runs the machine sweep before the tick", () => {
  test("a tick that never returns: the sweep already stopped the idle VM, before the tick began", async () => {
    const t = setup();
    const order: string[] = [];
    let releaseTick: () => void = () => {};
    const tickGate = new Promise<void>((r) => (releaseTick = r));
    const tickSpy = spyOn(tick, "tickPass").mockImplementation(async () => {
      order.push(`tick-start stops=${t.stops()}`);
      await tickGate;
      return RAN;
    });
    const run = main(["poll"], t.deps);
    try {
      await settle();
      await flush();
      expect(tickSpy).toHaveBeenCalledTimes(1);
      expect(order).toEqual(["tick-start stops=1"]);
      expect(t.stops()).toBe(1);
    } finally {
      releaseTick();
      await run;
    }
  });

  test("one sweep attempt per poll, before the tick and none after it", async () => {
    const t = setup();
    const order: string[] = [];
    const real = sweep.sweepMachines;
    spyOn(sweep, "sweepMachines").mockImplementation(async (d) => {
      order.push("sweep");
      await real(d);
    });
    spyOn(tick, "tickPass").mockImplementation(async () => {
      order.push("tick");
      return RAN;
    });
    await main(["poll"], t.deps);
    expect(order).toEqual(["sweep", "tick"]);
    expect(t.events("sweep.timeout")).toBe(0);
  });

  test("a sweep that never returns: one sweep.timeout at 60 s and the tick starts by 61 s", async () => {
    const t = setup();
    spyOn(sweep, "sweepMachines").mockImplementation(() => new Promise<void>(() => {}));
    let tickAt = -1;
    spyOn(tick, "tickPass").mockImplementation(async () => {
      tickAt = t.clock.now() - T;
      return RAN;
    });
    const run = main(["poll"], t.deps);
    await flush();
    expect(tickAt).toBe(-1);
    expect(t.events("sweep.timeout")).toBe(0);
    t.clock.advance(60 * SEC - 1);
    await flush();
    await flush();
    expect(tickAt).toBe(-1);
    expect(t.events("sweep.timeout")).toBe(0);
    t.clock.advance(1);
    await flush();
    await flush();
    expect(t.events("sweep.timeout")).toBe(1);
    await run;
    expect(t.events("sweep.timeout")).toBe(1);
    expect(tickAt).toBeGreaterThanOrEqual(0);
    expect(tickAt).toBeLessThan(61 * SEC);
  });

  test("a sweep that finishes its idle look after the timeout makes no stop; one tick", async () => {
    const t = setup();
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const slow: ProviderFactory = (config, deps) => {
      const real = t.providers.factory(config, deps);
      return {
        ...real,
        status: async () => {
          await gate;
          return real.status();
        },
      };
    };
    // The tick holds the poll open, so the store is still open when the late sweep goes on.
    let endTick: () => void = () => {};
    const tickHeld = new Promise<void>((r) => (endTick = r));
    const tickSpy = spyOn(tick, "tickPass").mockImplementation(async () => {
      await tickHeld;
      return RAN;
    });
    const real = sweep.sweepMachines;
    let lateSweep: Promise<void> = Promise.resolve();
    spyOn(sweep, "sweepMachines").mockImplementation((d) => {
      lateSweep = real(d);
      return lateSweep;
    });
    const run = main(["poll"], { ...t.deps, providers: slow });
    try {
      await flush();
      t.clock.advance(60 * SEC);
      await flush();
      await flush();
      expect(t.events("sweep.timeout")).toBe(1);
      release();
      await settle();
      await flush();
      expect(t.stops()).toBe(0);
    } finally {
      release();
      endTick();
      await run;
      await lateSweep;
    }
    expect(tickSpy).toHaveBeenCalledTimes(1);
    expect(t.events("sweep.timeout")).toBe(1);
  });

  test("a sweep that rejects in time is one sweep.error and the tick runs", async () => {
    const t = setup();
    spyOn(sweep, "sweepMachines").mockRejectedValue(new Error("boom"));
    const tickSpy = spyOn(tick, "tickPass").mockImplementation(async () => RAN);
    await main(["poll"], t.deps);
    expect(t.events("sweep.error")).toBe(1);
    expect(t.events("sweep.timeout")).toBe(0);
    expect(tickSpy).toHaveBeenCalledTimes(1);
  });

  test("a sweep that rejects after the timeout writes no event and leaks no rejection", async () => {
    const t = setup();
    let fail: (e: Error) => void = () => {};
    spyOn(sweep, "sweepMachines").mockImplementation(
      () => new Promise<void>((_, rej) => (fail = rej)),
    );
    spyOn(tick, "tickPass").mockImplementation(async () => RAN);
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    try {
      const run = main(["poll"], t.deps);
      await flush();
      t.clock.advance(60 * SEC);
      await flush();
      await flush();
      expect(t.events("sweep.timeout")).toBe(1);
      await run;
      fail(new Error("late"));
      await flush();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    expect(unhandled).toEqual([]);
    expect(t.events("sweep.timeout")).toBe(1);
    expect(t.events("sweep.error")).toBe(0);
  });
});
