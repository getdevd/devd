/** A refusal in which each named worker is full, loaded or unhealthy is a wait, not a blocker. */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { HEALTH_EVENT } from "../../../src/machines/health.ts";
import { type MachineLoad, unhealthyOf } from "../../../src/sessions/place.ts";
import * as spawnMod from "../../../src/sessions/spawn.ts";
import { placementOf } from "../../../src/sessions/spawn.ts";
import type { SlotCtx } from "../../../src/tick/finish.ts";
import * as finish from "../../../src/tick/finish.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeWorker } from "../../helpers/fake-worker.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { passTodoCards } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const HOUR = 3_600_000;
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const ssh = { host: "h", user: "u", key: "/k" };

type Health = ["repairing" | "broken", "old-version" | "no-answer"];

/** Workers w1..wN; `clone` false gives a worker with no configured clone. */
function world(o: {
  workers: Record<string, { clone: boolean }>;
  /** The workers the spawn reaches. */
  reachable: string[];
  /** The workers that still print another devd version, with the install error of each, if any. */
  stale?: Record<string, string | undefined>;
  loads?: Record<string, MachineLoad>;
  health?: Record<string, Health>;
}) {
  const dir = tempDir();
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "key\n");
  const machines: NonNullable<Config["machines"]> = {
    hq: { slots: 4 },
    ...Object.fromEntries(
      Object.entries(o.workers).map(([alias, w]) => [
        alias,
        {
          slots: 2,
          // A worker with an ssh login gets clones that devd makes; one without has only its listed ones.
          ...(w.clone
            ? { ssh, repos: { p: [`/${alias}/p`] } }
            : { repos: { other: [`/${alias}/o`] } }),
        },
      ]),
    ),
  };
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
    projects: { p: { repo: "/r", connection: "c" } },
    tick: { auto_spawn: true },
    machines,
    maxEngineers: 4,
  };
  const clock = new FakeClock(START);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  passTodoCards(fake, (f) => f(store));
  fake.put("B-1", "Todo", "ready");
  const runner = new StubRunner();
  addLiveTl(store, ["p"], clock.now(), runner);
  const setHealth = (machine: string, h: Health | "ok") =>
    store.appendEvent(HEALTH_EVENT, {
      machine,
      state: h === "ok" ? "ok" : h[0],
      reason: h === "ok" ? null : h[1],
      incident: 1,
    });
  for (const [m, h] of Object.entries(o.health ?? {})) setHealth(m, h);
  const attempts: string[] = [];
  const spawned: string[] = [];
  const ctx: SlotCtx = {
    config,
    env: { HOME: dir, K: "key" },
    tracker: fakeFactory({ c: fake }).factory,
    store,
    life: { clock, runner },
    unlocked: <T>(body: () => Promise<T>) => body(),
    lockLost: null,
    failed: false,
    tally: newTally(),
    seams: {
      // The refusal text is the real placement text plus the real note of a worker with another devd.
      spawn: async (argv: readonly string[]) => {
        const reachable = new Set(o.reachable);
        const placed = placementOf(
          { project: "p", noHq: true },
          {
            store,
            machines,
            worker: fakeWorker([]),
            loads: new Map(Object.entries(o.loads ?? {})),
          },
          reachable,
        );
        if (placed.ok) {
          spawned.push(String(argv[3]));
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        // The notes of a worker with another devd come from the real `namingStale`. A tree without
        // the export gives the plain text, so the test fails by its assertion.
        const stale = new Map(Object.keys(o.stale ?? {}).map((a) => [a, "0.0.1"]));
        const syncFailed = new Map(
          Object.entries(o.stale ?? {}).flatMap(([a, why]) =>
            why === undefined ? [] : [[a, why]],
          ),
        );
        const named =
          typeof spawnMod.namingStale === "function"
            ? spawnMod.namingStale(
                { kind: "limit", refusal: placed.error },
                { reachable, stale, syncFailed },
                { machines, version: "9.9.9" },
              )
            : null;
        const detail =
          named !== null && named.kind === "limit" ? named.refusal.detail : placed.error.detail;
        attempts.push(detail);
        return {
          exitCode: 1,
          stdout: "",
          stderr: `devd spawn: refused no-free-machine: ${detail}. Valid: a reachable machine with a free slot for the project. Next: wait for a slot\n`,
        };
      },
    },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  };
  /** The refusal line of the real placement with the given workers reachable. */
  const refusal = (reachable: ReadonlySet<string>) => {
    const placed = placementOf(
      { project: "p", noHq: true },
      { store, machines, worker: fakeWorker([]) },
      reachable,
    );
    return placed.ok ? "" : `devd spawn: refused no-free-machine: ${placed.error.detail}`;
  };
  return {
    refusal,
    unhealthy: () => unhealthyOf(store, machines),
    pass: () => finish.fillSlots(ctx, "p"),
    clock,
    setHealth,
    attempts,
    spawned,
    blockers: () => store.listBlockers().filter((b) => b.detail.includes("no-free-machine")),
  };
}

// On a tree without the export the call gives null, so the test fails by its assertion.
const capacityWait = (text: string, unhealthy: ReadonlyMap<string, string>): boolean | null =>
  typeof finish.isCapacityWait === "function" ? finish.isCapacityWait(text, unhealthy) : null;

describe("a refusal that names only full, loaded or unhealthy workers", () => {
  test("one loaded worker and two under repair for an old version open no blocker", async () => {
    const w = world({
      workers: { w1: { clone: true }, w2: { clone: true }, w3: { clone: true } },
      reachable: ["w1", "w2", "w3"],
      loads: { w1: { load1: 13, cores: 8 } },
      health: { w2: ["repairing", "old-version"], w3: ["repairing", "old-version"] },
    });
    await w.pass();
    expect(w.attempts[0]).toContain("w2: health is repairing (old-version)");
    expect(w.blockers()).toEqual([]);
  });

  test("an unhealthy worker with another devd whose install failed opens no blocker", async () => {
    const w = world({
      workers: { w1: { clone: true }, w2: { clone: true } },
      reachable: ["w1"],
      stale: { w2: "install failed: no route" },
      loads: { w1: { load1: 13, cores: 8 } },
      health: { w2: ["repairing", "old-version"] },
    });
    await w.pass();
    expect(w.attempts[0]).toContain("devd differs on w2");
    expect(w.blockers()).toEqual([]);
  });

  test("workers that are all broken and unreachable open no blocker", async () => {
    const w = world({
      workers: { w1: { clone: true }, w2: { clone: true } },
      reachable: [],
      health: { w1: ["broken", "no-answer"], w2: ["broken", "no-answer"] },
    });
    // The refusal text is the real placement text with every worker silent.
    const text = w.refusal(new Set());
    expect(text).toContain("not reachable: w1, w2");
    expect(capacityWait(text, w.unhealthy())).toBe(true);
    // A real pass makes no start attempt and opens no blocker.
    await w.pass();
    expect(w.spawned).toEqual([]);
    expect(w.blockers()).toEqual([]);
    // With one of them healthy, the same text is a fault.
    w.setHealth("w2", "ok");
    expect(capacityWait(text, w.unhealthy())).toBe(false);
  });

  test("workers that are broken because they do not answer open no blocker", async () => {
    const w = world({
      workers: { w1: { clone: true }, w2: { clone: true }, w3: { clone: true } },
      reachable: ["w3"],
      loads: { w3: { load1: 13, cores: 8 } },
      health: { w1: ["broken", "no-answer"], w2: ["broken", "no-answer"] },
    });
    await w.pass();
    expect(w.attempts[0]).toContain("not reachable: w1, w2");
    expect(w.blockers()).toEqual([]);
    // The same text with a healthy worker among the silent ones is a fault.
    w.setHealth("w2", "ok");
    expect(
      capacityWait(`devd spawn: refused no-free-machine: ${w.attempts[0]}`, w.unhealthy()),
    ).toBe(false);
  });
});

describe("a refusal with another cause stays a fault", () => {
  test("an unhealthy worker and a healthy worker with no configured clone open one blocker", async () => {
    const w = world({
      workers: { w1: { clone: true }, w2: { clone: false }, w3: { clone: true } },
      reachable: ["w1", "w2", "w3"],
      loads: { w1: { load1: 13, cores: 8 } },
      health: { w3: ["repairing", "old-version"] },
    });
    await w.pass();
    expect(w.attempts[0]).toContain("w2: no configured clone");
    expect(w.attempts[0]).toContain("w3: health is repairing (old-version)");
    expect(w.blockers()).toHaveLength(1);
  });

  test("a healthy worker with another devd opens one blocker", async () => {
    const w = world({
      workers: { w1: { clone: true }, w2: { clone: true } },
      reachable: ["w1"],
      stale: { w2: undefined },
      loads: { w1: { load1: 13, cores: 8 } },
    });
    await w.pass();
    expect(w.attempts[0]).toContain("devd differs on w2");
    expect(w.blockers()).toHaveLength(1);
  });
});

test("a change of health alone ends the longer wait and starts the card", async () => {
  const w = world({
    workers: { w1: { clone: true }, w2: { clone: true } },
    reachable: ["w1", "w2"],
    loads: { w2: { load1: 13, cores: 8 } },
    health: { w1: ["repairing", "old-version"] },
  });
  for (let i = 0; i < 5; i++) {
    await w.pass();
    if (i < 4) w.clock.advance(HOUR);
  }
  expect(w.attempts).toHaveLength(5);
  // Unchanged facts and a short time: the card stays in its wait.
  w.clock.advance(60_000);
  await w.pass();
  expect(w.attempts).toHaveLength(5);
  expect(w.blockers()).toEqual([]);
  w.setHealth("w1", "ok");
  await w.pass();
  expect(w.spawned).toEqual(["B-1"]);
});
