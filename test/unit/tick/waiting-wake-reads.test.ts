import { describe, expect, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { wakeWaitingEngineers } from "../../../src/tick/waiting-wake.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

function tickCtx(store: Store, phase?: TickCtx["phase"]): TickCtx {
  const clock = new FakeClock(1_800_000_000_000);
  const path = join(tempDir(), "config.json");
  writeFileSync(path, JSON.stringify({ projects: { p: { repo: "/r/o/p" } } }));
  const config = loadConfig(path);
  if (!config.ok) throw new Error("config");
  const nothing = { exitCode: 0, stdout: "", stderr: "" };
  const never = async (): Promise<never> => {
    throw new Error("unexpected call");
  };
  const ctx: TickCtx = {
    config: config.value,
    tracker: () => {
      throw new Error("no tracker");
    },
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life: {
      store,
      runner: new StubRunner(),
      machines: { hq: { slots: 4 } },
      clock,
      lockDir: tempDir(),
      rolesDir: tempDir(),
    },
    version: "0.0.0",
    env: {},
    seams: {
      scan: async () => nothing,
      raiseCap: async () => nothing,
      spawn: async () => nothing,
      worker: { live: never, stopUnit: never },
    },
    escalation: { to: [], afterTicks: 1 },
    tell: async () => nothing,
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  return phase === undefined ? ctx : { ...ctx, phase };
}

describe("waiting Engineer wake closes the marks of gone sessions", () => {
  test("reads the marks once, however many marks the store holds", async () => {
    const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(1_800_000_000_000));
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    for (let i = 0; i < 60; i++)
      store.appendEvent("tick.waiting-mark", { card: `A-${i}`, key: "k" });
    const ctx = tickCtx(store);
    const read = spyOn(store, "eventsOfKind");
    await wakeWaitingEngineers(ctx, "p");
    // Every mark belongs to a card with no running Engineer: each gets one clear.
    const clears = store.eventsOfKind("tick.waiting-clear");
    expect(clears.map((c) => c.data.card).sort()).toEqual(
      Array.from({ length: 60 }, (_, i) => `A-${i}`).sort(),
    );
    expect(clears.every((c) => c.data.why === "session gone")).toBe(true);
    // One read for all marks, not one for each mark.
    const marksRead = read.mock.calls.filter((args) => args.includes("tick.waiting-mark"));
    expect(marksRead).toHaveLength(1);
  });
});

describe("waiting Engineer wake times its steps", () => {
  test("a running Engineer gets one timing line for each step the rule takes", async () => {
    const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(1_800_000_000_000));
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    store.insertSession({
      session_id: "e1",
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "local",
      runtime: "claude",
      handle: "h",
      cwd: "/x",
      status: "running",
      started_at: 1,
    });
    const seen: string[] = [];
    await wakeWaitingEngineers(
      tickCtx(store, (name, project) => seen.push(`${project}/${name}`)),
      "p",
    );
    expect(seen).toEqual([
      "p/wakeWaiting.readMark",
      "p/wakeWaiting.verifyCheck",
      "p/wakeWaiting.idleWake",
      "p/wakeWaiting.turnEnded",
    ]);
  });
});
