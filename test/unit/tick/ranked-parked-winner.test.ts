/** A parked card is never ranked or started, and a ranked winner that does not start does not end the pass. */
import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { passSteps } from "../../../src/cli/tick.ts";
import { setBareIdCompat } from "../../../src/core/card-namespaces.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { addOwnerNeed } from "../../../src/core/owner-need.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { connectionOf } from "../../../src/tick/finish.ts";
import { isParked, recordPark } from "../../../src/tick/park.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { runSteps } from "../../../src/tick/steps.ts";
import { candidates } from "../../../src/tick/tl-wake.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { seedSpecState, specPass, VALID_CARD_TEXT } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { world } from "../../helpers/tl-wake-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NS = "w";

// The gate defers the cards in `gate.hold` only; every other call is the real gate.
const gate: { hold: Set<string> } = { hold: new Set() };
const realGate = await import("../../../src/tick/job-gate.ts");
const realGateJob = realGate.gateJob;
mock.module("../../../src/tick/job-gate.ts", () => ({
  ...realGate,
  gateJob: (...a: Parameters<typeof realGateJob>) =>
    gate.hold.has(a[1].card) ? null : realGateJob(...a),
}));
// A hook that runs once the ranking has answered: the card changes between the pick and the start.
const after: { run: (() => void) | null } = { run: null };
const realWake = await import("../../../src/tick/tl-wake.ts");
const realCandidates = realWake.candidates;
mock.module("../../../src/tick/tl-wake.ts", () => ({
  ...realWake,
  candidates: async (...a: Parameters<typeof realCandidates>) => {
    const picks = await realCandidates(...a);
    after.run?.();
    return picks;
  },
}));
afterEach(() => {
  gate.hold = new Set();
  after.run = null;
});
beforeAll(() => setBareIdCompat(false));
afterAll(() => setBareIdCompat(true));

describe("C1: one park read for a bare id and a key", () => {
  test("isParked, parkOf and the owner-need read answer alike for both forms", async () => {
    const park = await import("../../../src/tick/park.ts");
    expect(park.parkOf).toBeDefined();
    const w = world();
    recordPark(w.store, {
      card: `${NS}_A-1`,
      project: "p",
      reason: "hold",
      by: "operator",
      until: null,
      role: "owner",
    });
    addOwnerNeed(w.store, {
      card: `${NS}_A-2`,
      what: "a key",
      env: null,
      machine: "hq",
      project: "p",
      by: "operator",
    });
    for (const form of ["A-1", `${NS}_A-1`]) {
      expect(isParked(w.store, form, "p", w.config)).toBe(true);
      expect(park.parkOf(w.store, form, "p", w.config)?.card).toBe(`${NS}_A-1`);
    }
    for (const form of ["A-2", `${NS}_A-2`]) {
      expect(isParked(w.store, form, "p", w.config)).toBe(true);
      expect(park.ownerNeedsOf(w.store, w.config, "p", form)).toHaveLength(1);
    }
    // Another namespace with the same number is not matched.
    expect(isParked(w.store, "x_A-1", "p", w.config)).toBe(false);
    expect(park.ownerNeedsOf(w.store, w.config, "p", "x_A-2")).toHaveLength(0);
    expect(park.parkKey(w.config, "p", "A-1")).toBe(`${NS}_A-1`);
    expect(park.parkKey(w.config, "p", `${NS}_A-1`)).toBe(`${NS}_A-1`);
  });

  test("a card parked under its key is not a pick", async () => {
    const w = world();
    w.fake.put("A-1", "Todo", "parked", "", { priority: 2 });
    w.fake.put("A-2", "Todo", "plain");
    recordPark(w.store, {
      card: `${NS}_A-1`,
      project: "p",
      reason: "hold",
      by: "operator",
      until: null,
      role: "owner",
    });
    const open = connectionOf(w.ctx, "p");
    if (open === null) throw new Error("no connection");
    const picks = await candidates(w.ctx, open, ["w1"], "p");
    expect(picks?.map((p) => p.card)).toEqual(["A-2"]);
  });
});

const START = 1_800_000_000_000;
const STATES = [
  { id: "s-back", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

/** One project, one free slot, a fake tracker and a recording spawn seam; ranked by priority. */
function startWorld() {
  const dir = tempDir();
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "key\n");
  const machines: NonNullable<Config["machines"]> = {
    hq: { slots: 4 },
    w1: { slots: 1, ssh: { host: "h", user: "u", key: "/k" }, repos: { p: ["/w1/p"] } },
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
    rank: { keys: ["started", "priority", "age"] },
  };
  const clock = new FakeClock(START);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: fake });
  const runner = new StubRunner();
  addLiveTl(store, ["p"], clock.now(), runner);
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines,
    maxEngineers: 4,
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: tempDir(),
    ensure: async () => ok(undefined),
  };
  const spawned: string[] = [];
  /** A ready card with a PASS spec review, stored under its key. */
  const ready = (id: string, extra: Record<string, unknown> = {}) => {
    fake.put(id, "Todo", `card ${id}`, VALID_CARD_TEXT, extra);
    specPass(store, `${NS}_${id}`, VALID_CARD_TEXT, `card ${id}`);
  };
  const pass = async () => {
    const calls = new TickCalls(clock, { rowsMs: 1000 });
    calls.holdBack(1);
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
        scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
        raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        spawn: async (argv: readonly string[]) => {
          spawned.push(String(argv[3]));
          return { exitCode: 0, stdout: "", stderr: "" };
        },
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
      phase: () => {},
    };
    const steps = passSteps(ctx, config, calls).filter(
      (s) => s.name.startsWith("project:") || s.name.startsWith("maintenance:"),
    );
    await runSteps(ctx, steps);
  };
  const skips = () =>
    store
      .eventsOfKind("tick.start-skipped")
      .filter((e) => e.data.rule === "rankedStart")
      .map((e) => ({ reason: e.data.reason, card: e.data.card, why: e.data.why }));
  return { store, fake, ready, pass, spawned, skips };
}

describe("C2: a parked top-ranked card does not end the pass", () => {
  test("the second ready card is started", async () => {
    const w = startWorld();
    w.ready("A-1", { priority: 2 });
    w.ready("A-2");
    recordPark(w.store, {
      card: `${NS}_A-1`,
      project: "p",
      reason: "hold",
      by: "operator",
      until: null,
      role: "owner",
    });
    await w.pass();
    expect(w.spawned.map((c) => c.replace(`${NS}_`, ""))).toEqual(["A-2"]);
  });
});

describe("C3: a winner that does not start leaves one record and the pass goes on", () => {
  test("a winner refused for its spec: why review", async () => {
    const w = startWorld();
    w.ready("A-1", { priority: 2 });
    w.ready("A-2");
    // The spec is no longer a PASS when the start checks it.
    after.run = () => seedSpecState(w.store, `${NS}_A-1`, "FAIL");
    await w.pass();
    expect(w.skips()).toEqual([{ reason: "winner-held", card: "A-1", why: "review" }]);
    expect(w.spawned.map((c) => c.replace(`${NS}_`, ""))).toEqual(["A-2"]);
  });

  test("a winner refused by the gate: why gate", async () => {
    const w = startWorld();
    w.ready("A-1", { priority: 2 });
    w.ready("A-2");
    gate.hold = new Set(["A-1"]);
    await w.pass();
    expect(w.skips()).toEqual([{ reason: "winner-held", card: "A-1", why: "gate" }]);
    expect(w.spawned.map((c) => c.replace(`${NS}_`, ""))).toEqual(["A-2"]);
  });
});
