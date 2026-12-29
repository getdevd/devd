import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { VERSION } from "../../../src/core/version.ts";
import { newTally, type TickCtx, tickProject } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

async function pass(produce: () => Promise<[]>) {
  const dir = tempDir();
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const never = async (): Promise<never> => {
    throw new Error("no such call");
  };
  const ctx: TickCtx = {
    config: { connections: {}, projects: { p: { repo: "/r", connection: "c" } } },
    env: {},
    tracker: fakeFactory({ c: new FakeTracker([]) }).factory,
    store,
    unlocked: (body) => body(),
    lockLost: null,
    life: { store, clock, runner: new StubRunner(), lockDir: dir, rolesDir: dir },
    version: "0",
    seams: {
      scan: async () => ({ exitCode: 0, stdout: '{"rows":[]}', stderr: "" }),
      raiseCap: never,
      spawn: never,
      worker: { live: never, stopUnit: never },
    },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    escalation: { to: ["tl", "em", "owner"], afterTicks: 3, noticesPerHour: 1000 },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  try {
    await tickProject("p", ctx, produce);
    return store.eventsOfKind("tick.run");
  } finally {
    store.close();
  }
}

test("a pass writes one tick.run that holds the devd version", async () => {
  const runs = await pass(async () => []);
  expect(runs).toHaveLength(1);
  expect(runs[0]?.data.version).toBe(VERSION);
});

test("a pass whose rules failed writes a tick.run with the version too", async () => {
  const runs = await pass(async () => {
    throw new Error("rules failed");
  });
  expect(runs).toHaveLength(1);
  expect(runs[0]?.data.version).toBe(VERSION);
});
