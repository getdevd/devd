/** The groom, the finish step and the staging deploy step run before any shared maintenance step. */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { passSteps } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { runSteps } from "../../../src/tick/steps.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { passTodoCards } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The own-share steps that ran, in order, as `step:project`: each is a timed phase when it starts. */
const ran: string[] = [];

const START = 1_800_000_000_000;
const PASS_MS = 150_000;
const RESERVE = 15_000;
const NAMES = ["p1", "p2", "p3", "p4"];
const OWN = ["groomPass", "finishLanded", "runStagingDeploys"];
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

function world() {
  ran.length = 0;
  const dir = tempDir();
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "key\n");
  const projects: NonNullable<Config["projects"]> = {};
  for (const n of NAMES) projects[n] = { repo: `/r/${n}`, connection: "c" };
  const config: Config = {
    linear: { key_file: keyFile },
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects,
    tick: { auto_spawn: false },
    machines: { hq: { slots: 4 } },
    maxEngineers: 4,
  };
  const clock = new FakeClock(START);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  passTodoCards(fake, (f) => f(store));
  const { factory } = fakeFactory({ c: fake });
  const runner = new StubRunner();
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: config.machines ?? {},
    maxEngineers: 4,
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: tempDir(),
    ensure: async () => ok(undefined),
  };
  const calls = new TickCalls(clock);
  calls.holdBack(RESERVE);
  /** The shared maintenance steps of every project, in order, as `rule:project`. */
  const shared: string[] = [];
  const spend = { on: true };
  const ctx: TickCtx = {
    config,
    tracker: calls.tracker(factory),
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: { HOME: dir, K: "key" },
    calls,
    seams: {
      scan: async () => ({ exitCode: 0, stdout: '{"rows":[]}', stderr: "" }),
      raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      worker: {
        live: async () => {
          throw new Error("no worker");
        },
        stopUnit: async () => {
          throw new Error("no worker");
        },
      },
    },
    escalation: { to: [], afterTicks: 1 },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
    phase: (phase, project) => {
      if (OWN.includes(phase) && project !== null) ran.push(`${phase}:${project}`);
      if (spend.on && phase === "wakeIdleTl") {
        // A shared maintenance step that uses the whole pass budget.
        shared.push(`${phase}:${project}`);
        clock.advance(PASS_MS);
      }
    },
  };
  const run = async () => {
    const steps = passSteps(ctx, config, calls).filter(
      (s) =>
        s.name.startsWith("project:") ||
        s.name === "releaseFirst" ||
        s.name === "ownShares" ||
        s.name.startsWith("maintenance:"),
    );
    await runSteps(ctx, steps);
  };
  const skips = () =>
    store
      .eventsOfKind("tick.step-skipped")
      .filter((e) => OWN.includes(String(e.data.step)))
      .map((e) => `${e.data.step}:${e.data.project}:${e.data.reason}`);
  return { run, store, clock, calls, shared, skips, ctx, spend };
}

describe("C1: the own-share steps come before the shared maintenance steps", () => {
  test("each runs once for every project before the first shared step, and every project writes tick.run", async () => {
    const w = world();
    // The shared steps are spied through the pass log: `ran` is complete when the first one starts.
    const before: string[][] = [];
    const first = w.shared.push.bind(w.shared);
    w.shared.push = (...a: string[]) => {
      if (w.shared.length === 0) before.push([...ran]);
      return first(...a);
    };
    await w.run();
    expect(w.shared.length).toBeGreaterThan(0);
    const expected = NAMES.flatMap((p) => OWN.map((s) => `${s}:${p}`)).sort();
    expect([...ran].sort()).toEqual(expected);
    expect(before).toHaveLength(1);
    expect([...(before[0] ?? [])].sort()).toEqual(expected);
    expect(w.skips()).toEqual([]);
    expect(
      w.store
        .eventsOfKind("tick.run")
        .map((e) => e.data.project)
        .sort(),
    ).toEqual(NAMES);
  });
});

describe("C2: below the floor the own-share steps write a skip event", () => {
  test("each step writes one skip per project, no error, and maintenance calls none of them", async () => {
    const w = world();
    // 10 s are left when the step starts: less than the reserve and the write allowance.
    w.clock.advance(PASS_MS - 10_000);
    await w.run();
    expect(ran).toEqual([]);
    const got = w.skips();
    for (const p of NAMES)
      for (const s of OWN) {
        const mine = got.filter((x) => x.startsWith(`${s}:${p}:`));
        expect(mine).toHaveLength(1);
        expect(mine[0]).toMatch(/:(reserve-floor|pass-expired)$/);
      }
    expect(got).toHaveLength(NAMES.length * OWN.length);
    expect(w.store.eventsOfKind("tick.error")).toEqual([]);
  });

  test("produceMaintenance calls none of the three steps", async () => {
    const w = world();
    w.spend.on = false;
    const { produceMaintenance } = await import("../../../src/tick/rules.ts");
    const { listCards } = await import("../../../src/trackers/cards.ts");
    await produceMaintenance("p1", w.ctx, {
      flags: [],
      rows: [],
      listOnce: listCards,
      forgetList: () => {},
    });
    expect(ran).toEqual([]);
  });
});
