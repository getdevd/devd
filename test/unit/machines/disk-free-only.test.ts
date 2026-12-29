/** A disk is full by its free space only: a high percent with enough free space gets work. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import type { DiskReading } from "../../../src/machines/disk.ts";
import { resourceGate } from "../../../src/machines/resource-gate.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const GIB = 1024 ** 3;
const ssh = { host: "h", user: "u", key: "/k" };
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
  machines: { w: { slots: 2, ssh, repos: { p: ["/w1"] } } },
};

/** `diskUse` stores the reading of the main machine and of the worker `w`; returns the store. */
async function stored(reading: DiskReading): Promise<Store> {
  const dir = tempDir();
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const never = async (): Promise<never> => {
    throw new Error("no such call");
  };
  const ctx: TickCtx = {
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
      hostDisk: () => reading,
      worker: { live: never, stopUnit: never, diskUse: async () => reading },
    },
    escalation: { to: ["tl", "em", "owner"], afterTicks: 3 },
    tell: async () => ({ exitCode: 1, stdout: "", stderr: "no tell" }),
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const { diskUse } = await import("../../../src/tick/disk-use.ts");
  await diskUse(ctx, "p");
  return store;
}

describe("a disk is full by its free space only", () => {
  test("95% used with 50 GiB free is ok on the main machine and on a worker", async () => {
    const store = await stored({ percent: 95, availableBytes: 50 * GIB });
    for (const machine of ["hq", "w"])
      expect(resourceGate(store, machine, "engineer")).toEqual({ result: "ok" });
  });

  test("60% used with 10 GiB free defers with disk on the main machine and on a worker", async () => {
    const store = await stored({ percent: 60, availableBytes: 10 * GIB });
    for (const machine of ["hq", "w"])
      expect(resourceGate(store, machine, "engineer")).toEqual({
        result: "defer",
        reason: "disk",
      });
  });

  test("free space exactly at the critical line is ok", async () => {
    const store = await stored({ percent: 99, availableBytes: 15 * GIB });
    expect(resourceGate(store, "w", "engineer")).toEqual({ result: "ok" });
  });
});
