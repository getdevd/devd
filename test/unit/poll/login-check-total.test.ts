import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import type { WorkerClient } from "../../../src/remote/worker.ts";
import { fakeWorker } from "../../helpers/fake-worker.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise<void>((r) => setImmediate(r));
};

function world(machines: string[]) {
  const dir = tempDir();
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const asked: string[] = [];
  const limits: (number | undefined)[] = [];
  const worker: WorkerClient = {
    ...fakeWorker([]),
    login: (alias, timeoutMs) => {
      asked.push(alias);
      limits.push(timeoutMs);
      return new Promise<never>(() => {});
    },
  };
  const warnings: string[] = [];
  const run = async () => {
    const mod = await import("../../../src/poll/login-check.ts").catch(() => null);
    expect(mod?.checkLogins).toBeDefined();
    let ended = false;
    const done = mod
      ?.checkLogins({
        store,
        clock,
        config: { machines: Object.fromEntries(machines.map((m) => [m, { slots: 1 }])) },
        machine: {
          clock,
          logger: new MemoryLogger(clock),
          env: { PATH: "/bin" },
          which: () => "/bin/x",
          probe: fakeProbe({ claudeInstalled: async () => true, claudeLoggedIn: async () => true }),
        },
        worker,
        lockDir: join(dir, "locks"),
        warn: (l) => warnings.push(l),
      })
      .then(() => {
        ended = true;
      });
    for (let i = 0; i < 60 && !ended; i++) {
      await flush();
      clock.advance(1000);
    }
    await flush();
    expect(ended).toBe(true);
    await done;
  };
  return { clock, store, asked, limits, run, warnings };
}

describe("the login check spends one total on the machines", () => {
  test("silent machines are cut, the rest wait, and the next check starts with them", async () => {
    const w = world(["m0", "m1", "m2", "m3"]);
    const start = w.clock.now();
    await w.run();
    // Each silent machine is cut at the 4 s total, which allows one read.
    expect(w.asked).toEqual(["m0"]);
    // The worker call itself gets the limit, so its ssh child is killed there.
    expect(w.limits).toEqual([4_000]);
    expect(w.clock.now() - start).toBeLessThanOrEqual(6_000);
    const first = w.store.newestEventOfKind("login.check");
    expect(first?.data.skipped).toEqual(["m1", "m2", "m3"]);
    // Not complete: the next poll, a minute later, runs again and starts with the skipped ones.
    w.asked.length = 0;
    w.clock.advance(60_000);
    await w.run();
    expect(w.asked).toEqual(["m1"]);
  });
});
