/** A worker under the critical free space gets no new Engineer, and the EM hears of it once per rise. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import type { DiskReading } from "../../../src/machines/disk.ts";
import { placementOf } from "../../../src/sessions/spawn.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { messagesOfKind } from "../../helpers/alarm-messages.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeWorker } from "../../helpers/fake-worker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const gib = 1024 ** 3;
const low: DiskReading = { percent: 95, availableBytes: 10 * gib };
const ample: DiskReading = { percent: 40, availableBytes: 100 * gib };
const ssh = { host: "h", user: "u", key: "/k" };
const machines = {
  a: { slots: 2, ssh, repos: { p: ["/a1"] } },
  b: { slots: 2, ssh, repos: { p: ["/b1"] } },
};
const config: Config = {
  connections: {
    c: {
      kind: "linear",
      workspace: "w",
      team: "A",
      api_key_env: "K",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { p: { repo: "/r", connection: "c" } },
  machines,
};

function rig() {
  const dir = tempDir();
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const reading: Record<string, DiskReading | number | null> = {};
  const never = async (): Promise<never> => {
    throw new Error("no such call");
  };
  const ctx = (): TickCtx => ({
    config,
    env: { HOME: dir },
    tracker: fakeFactory({}).factory,
    store,
    unlocked: (body) => body(),
    lockLost: null,
    life: { store, clock, runner: new StubRunner(), lockDir: dir, rolesDir: dir },
    version: "0",
    seams: {
      scan: never,
      raiseCap: never,
      spawn: never,
      worker: { live: never, stopUnit: never, diskUse: async (alias) => reading[alias] ?? null },
    },
    escalation: { to: ["tl", "em", "owner"], afterTicks: 3 },
    tell: async () => ({ exitCode: 1, stdout: "", stderr: "no tell" }),
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  });
  const tick = async () => {
    const mod = await import("../../../src/tick/disk-use.ts").catch(() => null);
    expect(mod?.diskUse).toBeDefined();
    await mod?.diskUse(ctx(), "p");
  };
  const place = () =>
    placementOf(
      { project: "p", noHq: true },
      { store, machines, worker: fakeWorker([]), maxEngineers: undefined },
      new Set(["a", "b"]),
    );
  return {
    store,
    reading,
    get told(): string[] {
      return messagesOfKind(store, "worker-disk-full", "em").map((m) => m.text);
    },
    tick,
    place,
  };
}

describe("disk limit on placement", () => {
  test("warns, holds new placement under the critical free-space threshold, and recovers", async () => {
    const r = rig();
    r.reading.a = r.reading.b = { percent: 70, availableBytes: 20 * gib };
    await r.tick();
    expect(r.place().ok).toBe(true);
    expect(r.told).toHaveLength(2);

    r.reading.a = r.reading.b = { percent: 80, availableBytes: 14 * gib };
    await r.tick();
    expect(r.place().ok).toBe(false);
    expect(r.told).toHaveLength(4);
    await r.tick();
    expect(r.told).toHaveLength(4);

    r.reading.a = { percent: 79, availableBytes: 15 * gib };
    await r.tick();
    const placed = r.place();
    expect(placed.ok && placed.value.machine).toBe("a");
  });

  test("a reading under the critical free space on every worker refuses with the disk reason", async () => {
    const r = rig();
    r.reading.a = low;
    r.reading.b = { percent: 93, availableBytes: 5 * gib };
    await r.tick();
    const placed = r.place();
    expect(placed.ok).toBe(false);
    if (!placed.ok) expect(placed.error.detail).toContain("critical free-space line");
  });

  test("only the worker with enough free space gets the Engineer", async () => {
    const r = rig();
    r.reading.a = low;
    r.reading.b = ample;
    await r.tick();
    const placed = r.place();
    expect(placed.ok && placed.value.machine).toBe("b");
  });

  test("a worker with no reading is not refused; free space exactly at the line is not under it", async () => {
    const r = rig();
    expect(r.place().ok).toBe(true);
    r.reading.a = { percent: 92, availableBytes: 15 * gib };
    r.reading.b = { percent: 99, availableBytes: 15 * gib };
    await r.tick();
    expect(r.place().ok).toBe(true);
  });
});

describe("disk warning of the tick", () => {
  test("tells once while critical, and again only after a fall and a new rise", async () => {
    const r = rig();
    r.reading.a = low;
    await r.tick();
    expect(r.told.length).toBe(1);
    expect(r.told[0]).toContain("worker a");
    await r.tick();
    expect(r.told.length).toBe(1);
    r.reading.a = ample;
    await r.tick();
    expect(r.told.length).toBe(1);
    r.reading.a = low;
    await r.tick();
    expect(r.told.length).toBe(2);
  });

  test("a high percent with enough free space tells nothing and ends the notice", async () => {
    const r = rig();
    r.reading.a = { percent: 97, availableBytes: 50 * gib };
    await r.tick();
    expect(r.told.length).toBe(0);
    r.reading.a = low;
    await r.tick();
    r.reading.a = { percent: 97, availableBytes: 50 * gib };
    await r.tick();
    r.reading.a = low;
    await r.tick();
    expect(r.told.length).toBe(2);
  });
});

describe("a stopped worker", () => {
  test("is not read", async () => {
    const r = rig();
    r.reading.a = low;
    r.store.setMachinePower({
      machine: "a",
      state: "stopped",
      changed_at: 0,
      idle_polls: 0,
      idle_since: null,
    });
    await r.tick();
    expect(r.told.length).toBe(0);
    expect(r.place().ok).toBe(true);
  });
});

describe("parseDiskPercent", () => {
  test("reads the df column and rejects other text", async () => {
    const mod = await import("../../../src/machines/disk.ts").catch(() => null);
    expect(mod?.parseDiskPercent).toBeDefined();
    expect(mod?.parseDiskPercent("Use%\n 95%\n")).toBe(95);
    expect(mod?.parseDiskPercent("Use%\n")).toBeNull();
    expect(mod?.parseDiskPercent("Use%\n 195%\n")).toBeNull();
  });
});
