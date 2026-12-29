/** Every pass starts the ready cards of all projects before any project's maintenance runs. */
import { afterEach, describe, expect, mock, test } from "bun:test";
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
import { addLiveTl } from "../../helpers/live-tl.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { passTodoCards } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Two gates are set from outside: the day cap and the ranked pick. Each stays the real function
// unless a case sets its hook.
const hooks: {
  dayCap: boolean;
  ranked: { card: string; resume: boolean }[] | null;
} = { dayCap: false, ranked: null };
const realSpend = await import("../../../src/tick/spend.ts");
const realWake = await import("../../../src/tick/tl-wake.ts");
// The real functions are kept first: the module namespace itself points at the mock afterwards.
const realDayCap = realSpend.dayCapHeld;
const realCandidates = realWake.candidates;
mock.module("../../../src/tick/spend.ts", () => ({
  ...realSpend,
  dayCapHeld: (...a: Parameters<typeof realDayCap>) => (hooks.dayCap ? true : realDayCap(...a)),
}));
mock.module("../../../src/tick/tl-wake.ts", () => ({
  ...realWake,
  candidates: (...a: Parameters<typeof realCandidates>) =>
    hooks.ranked === null ? realCandidates(...a) : Promise.resolve(hooks.ranked),
}));

afterEach(() => {
  hooks.dayCap = false;
  hooks.ranked = null;
});

const START = 1_800_000_000_000;
const sid = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`;
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const ROWS_MS = 1000;

type Opts = {
  /** The Engineer slots of the one worker. */
  slots?: number;
  autoSpawnOff?: string;
  startWithoutTl?: boolean;
  rank?: boolean;
  /** A running Engineer of project p holds a slot, and a stopped one of p waits for a slot. */
  stoppedWaiter?: boolean;
  /** A second worker with a free slot, so a ranked pick has room while the first is full. */
  freeWorker?: boolean;
  /** A gone Engineer of p that a ranked pick can resume. */
  goneSession?: boolean;
  /** The phase whose end uses up the rows budget. */
  spendAt?: string;
  scanFails?: boolean;
  noTodo?: boolean;
};

function world(o: Opts = {}) {
  const dir = tempDir();
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "key\n");
  const machines: NonNullable<Config["machines"]> = {
    hq: { slots: 4 },
    ...(o.freeWorker === true
      ? {
          w2: {
            slots: 1,
            ssh: { host: "h2", user: "u", key: "/k" },
            repos: { p: ["/w2/p"], q: ["/w2/q"] },
          },
        }
      : {}),
    w1: {
      slots: o.slots ?? 2,
      ssh: { host: "h", user: "u", key: "/k" },
      repos: { p: ["/w1/p"], q: ["/w1/q"] },
    },
  };
  const conn = (name: string): NonNullable<Config["connections"]>[string] => ({
    kind: "linear",
    workspace: name,
    team: "A",
    api_key_env: "K",
    states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
  });
  const config: Config = {
    linear: { key_file: keyFile },
    connections: { c1: conn("w1"), c2: conn("w2") },
    projects: {
      p: {
        repo: "/r1",
        connection: "c1",
        ...(o.autoSpawnOff === "p" ? { tick: { auto_spawn: false } } : {}),
      },
      q: { repo: "/r2", connection: "c2" },
    },
    tick: { auto_spawn: true, ...(o.startWithoutTl === true ? { start_without_tl: true } : {}) },
    machines,
    maxEngineers: 4,
    ...(o.rank === true ? { rank: { keys: ["started"] } } : {}),
  };
  const clock = new FakeClock(START);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const fakes = { p: new FakeTracker(STATES), q: new FakeTracker(STATES) };
  passTodoCards(fakes.p, (f) => f(store));
  passTodoCards(fakes.q, (f) => f(store));
  const { factory } = fakeFactory({ c1: fakes.p, c2: fakes.q });
  const runner = new StubRunner();
  const rows: Record<string, Record<string, unknown>[]> = { p: [], q: [] };
  void rows;
  if (o.noTodo !== true) {
    fakes.p.put("P-1", "Todo", "ready p");
    fakes.q.put("Q-1", "Todo", "ready q");
  }
  const addSession = (n: number, card: string, status: "running" | "gone") => {
    insertOpen(store, {
      session_id: sid(n),
      name: `eng:${card}`,
      role: "engineer",
      card_id: card,
      project: "p",
      machine: "w1",
      runtime: "fake",
      handle: "h",
      cwd: `/w1/p-${n}`,
      status: "running",
      started_at: START,
    });
    if (status === "gone") store.recordSessionExit(sid(n), null);
    else runner.status_.set(sid(n), "running");
  };
  if (o.stoppedWaiter === true) {
    // The one slot is taken; a stopped Engineer whose condition holds finds no room.
    addSession(1, "R-1", "running");
    addSession(2, "W-1", "gone");
    fakes.p.put("W-1", "In Progress", "waits");
    fakes.p.put("A-9", "Done", "dependency");
    const stop = store.appendEvent("tick.wait-stop", {
      session: sid(2),
      card: "W-1",
      project: "p",
      until: null,
      reason: "waits for A-9",
      rule: "waiting",
      condition: { kind: "dependency", ref: "A-9" },
      started: START - 1000,
    });
    store.appendEvent("session.exit", { session: sid(2), reason: "waiting", rule: "waiting" });
    void stop;
  }
  if (o.goneSession === true) {
    addSession(4, "G-1", "gone");
    fakes.p.put("G-1", "In Progress", "stopped");
  }
  addLiveTl(store, ["p", "q"], clock.now(), runner);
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
  const phases: { phase: string; project: string | null }[] = [];
  const scans: string[] = [];
  /** A new pass context and budget: the rows budget of an earlier pass does not carry over. */
  const fresh = () => {
    const calls = new TickCalls(clock, { rowsMs: ROWS_MS });
    calls.holdBack(1);
    return { calls, ctx: ctxOf(calls) };
  };
  const ctxOf = (calls: TickCalls): TickCtx => ({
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
      scan: async (project: string) => {
        scans.push(project);
        if (o.scanFails === true) return { exitCode: 1, stdout: "", stderr: "x" };
        return { exitCode: 0, stdout: JSON.stringify({ rows: rows[project] ?? [] }), stderr: "" };
      },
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
    phase: (phase, project) => {
      phases.push({ phase, project });
      if (phase === o.spendAt || `${phase}:${project}` === o.spendAt) clock.advance(ROWS_MS);
    },
  });
  /** One pass of the project steps: the starts of all projects, then their maintenance. */
  const pass = async () => {
    phases.length = 0;
    const { calls, ctx } = fresh();
    const steps = passSteps(ctx, config, calls).filter(
      (s) => s.name.startsWith("project:") || s.name.startsWith("maintenance:"),
    );
    await runSteps(ctx, steps);
  };
  const skips = (rule?: string) =>
    store
      .eventsOfKind("tick.start-skipped")
      .filter((e) => rule === undefined || e.data.rule === rule)
      .map((e) => ({ project: e.data.project, rule: e.data.rule, reason: e.data.reason }));
  const count = (phase: string, project?: string) =>
    phases.filter((x) => x.phase === phase && (project === undefined || x.project === project))
      .length;
  return { pass, store, spawned, phases, skips, count, runner, scans, clock };
}

const order = (w: ReturnType<typeof world>, phase: string) =>
  w.phases.flatMap((x, i) => (x.phase === phase ? [i] : []));

describe("C1: starts of all projects come before maintenance", () => {
  test("a maintenance rule that spends the budget does not delay the start of the second project", async () => {
    const w = world({ spendAt: "closeoutHandoff" });
    await w.pass();
    expect([...w.spawned].sort()).toEqual(["P-1", "Q-1"]);
    const fills = order(w, "fillSlots");
    const closeouts = order(w, "closeoutHandoff");
    expect(fills).toHaveLength(2);
    expect(Math.max(...fills)).toBeLessThan(Math.min(...closeouts));
    // The first project's closeout ran and used the budget; the second project's maintenance is cut.
    expect(closeouts).toHaveLength(1);
    expect(w.phases[closeouts[0] ?? 0]?.project).toBe("p");
  });

  test("no start rule of any project runs after a maintenance rule", async () => {
    const w = world();
    await w.pass();
    const names = w.phases.map((x) => x.phase);
    const firstMaintenance = names.indexOf("wakeIdleTl");
    for (const start of ["fillSlots", "fillStranded", "stopFinished", "verifyLanded"])
      for (const i of order(w, start)) expect(i).toBeLessThan(firstMaintenance);
  });
});

describe("C2: a skipped start rule writes one event", () => {
  const cases: {
    name: string;
    rule: string;
    reason: string;
    opts: Opts;
    set?: () => void;
    ran: string;
  }[] = [
    {
      name: "fillStranded: slot-wait",
      rule: "fillStranded",
      reason: "slot-wait",
      opts: { stoppedWaiter: true, slots: 1 },
      ran: "fillStranded",
    },
    {
      name: "fillStranded: day-cap",
      rule: "fillStranded",
      reason: "day-cap",
      opts: {},
      set: () => {
        hooks.dayCap = true;
      },
      ran: "fillStranded",
    },
    {
      name: "fillStranded: auto-spawn-off",
      rule: "fillStranded",
      reason: "auto-spawn-off",
      opts: { autoSpawnOff: "p" },
      ran: "fillStranded",
    },
    {
      name: "rankedStart: slot-wait",
      rule: "rankedStart",
      reason: "slot-wait",
      opts: { rank: true, stoppedWaiter: true, slots: 1, freeWorker: true },
      set: () => {
        hooks.ranked = [{ card: "P-1", resume: false }];
      },
      ran: "rankedStart",
    },
    {
      name: "rankedStart: budget-ended",
      rule: "rankedStart",
      reason: "budget-ended",
      opts: { rank: true, spendAt: "restartGoneTl" },
      set: () => {
        hooks.ranked = [{ card: "P-1", resume: false }];
      },
      ran: "rankedStart",
    },
    {
      name: "fillSlots: slot-wait",
      rule: "fillSlots",
      reason: "slot-wait",
      opts: { stoppedWaiter: true, slots: 1 },
      ran: "fillSlots",
    },
    {
      name: "fillSlots: day-cap",
      rule: "fillSlots",
      reason: "day-cap",
      opts: {},
      set: () => {
        hooks.dayCap = true;
      },
      ran: "fillSlots",
    },
    {
      name: "fillSlots: ranked-resume",
      rule: "fillSlots",
      reason: "ranked-resume",
      opts: { rank: true, goneSession: true, slots: 2 },
      set: () => {
        hooks.ranked = [{ card: "G-1", resume: true }];
      },
      ran: "fillSlots",
    },
    {
      name: "fillSlots: auto-spawn-off",
      rule: "fillSlots",
      reason: "auto-spawn-off",
      opts: { autoSpawnOff: "p" },
      ran: "fillSlots",
    },
    {
      name: "fillSlots: budget-ended",
      rule: "fillSlots",
      reason: "budget-ended",
      opts: { spendAt: "restartGoneTl:p" },
      ran: "fillSlots",
    },
    {
      name: "fillSlots: rows-unread",
      rule: "fillSlots",
      reason: "rows-unread",
      opts: { scanFails: true },
      ran: "fillSlots",
    },
  ];
  for (const c of cases) {
    test(c.name, async () => {
      const w = world(c.opts);
      c.set?.();
      await w.pass();
      const mine = w.skips(c.rule).filter((e) => e.project === "p");
      expect(mine).toEqual([{ project: "p", rule: c.rule, reason: c.reason }]);
      if (c.rule === "fillSlots") expect(w.count("fillSlots", "p")).toBe(0);
      // Over 5 passes with the gate set, 5 events exist.
      for (let i = 0; i < 4; i++) {
        c.set?.();
        await w.pass();
      }
      expect(w.skips(c.rule).filter((e) => e.project === "p")).toHaveLength(5);
    });
  }

  test("a pass in which fillSlots runs writes no skip for it and calls it once", async () => {
    const w = world();
    await w.pass();
    expect(w.skips("fillSlots")).toEqual([]);
    expect(w.count("fillSlots", "p")).toBe(1);
    expect(w.count("fillSlots", "q")).toBe(1);
  });
});

/** The kinds of event a pass over these worlds can write, other than the two this change adds. */
const TRACED = [
  "session.resume",
  "session.exit",
  "tick.act",
  "tick.stop-cleared",
  "tick.not-started",
  "tick.error",
  "tick.deferral",
  "tick.pick",
  "tick.flag",
  "tick.blocker",
  "tick.notice",
  "tick.wait-wake",
];

/** The events a pass left, as plain data. */
const trace = (w: ReturnType<typeof world>) =>
  w.store.eventsOfKind(...TRACED).map((e) => ({ kind: e.kind, data: e.data }));

/** The events and spawns of the two C3 worlds on the base commit, before this change. */
const BASE: Record<
  string,
  { events: { kind: string; data: Record<string, unknown> }[]; spawned: string[] }
> = {
  wait: {
    events: [
      {
        kind: "session.exit",
        data: {
          session: "00000000-0000-4000-8000-000000000002",
          name: "eng:W-1",
          card: "W-1",
          reason: null,
          path: "ended",
        },
      },
      {
        kind: "session.exit",
        data: {
          session: "00000000-0000-4000-8000-000000000002",
          reason: "waiting",
          rule: "waiting",
        },
      },
      {
        kind: "tick.stop-cleared",
        data: {
          stop: 5,
          session: "00000000-0000-4000-8000-000000000002",
          card: "W-1",
          rule: "waiting",
          source: "dependency",
          since: 1800000000000,
          evidence: "tracker shows A-9 [object Object]",
        },
      },
      {
        kind: "tick.deferral",
        data: {
          project: "p",
          card: "W-1",
          stage: "resume",
          error: "resume refused: no machine has a free slot for p [w1: full (eng:R-1)]",
        },
      },
      { kind: "tick.not-started", data: { project: "q", card: "Q-1", reason: "slots" } },
    ],
    spawned: [],
  },
  resume: {
    events: [
      {
        kind: "session.exit",
        data: {
          session: "00000000-0000-4000-8000-000000000002",
          name: "eng:W-1",
          card: "W-1",
          reason: null,
          path: "ended",
        },
      },
      {
        kind: "session.exit",
        data: {
          session: "00000000-0000-4000-8000-000000000002",
          reason: "waiting",
          rule: "waiting",
        },
      },
      {
        kind: "tick.stop-cleared",
        data: {
          stop: 5,
          session: "00000000-0000-4000-8000-000000000002",
          card: "W-1",
          rule: "waiting",
          source: "dependency",
          since: 1800000000000,
          evidence: "tracker shows A-9 [object Object]",
        },
      },
      {
        kind: "session.resume",
        data: {
          session: "00000000-0000-4000-8000-000000000002",
          by: "tick",
          rule: "wait-resume",
          stop: 5,
        },
      },
      {
        kind: "tick.act",
        data: {
          key: "wait-resume:5",
          card: "W-1",
          session: "00000000-0000-4000-8000-000000000002",
          action: "resume",
        },
      },
      { kind: "tick.not-started", data: { project: "p", card: "P-1", reason: "slots" } },
      { kind: "tick.not-started", data: { project: "q", card: "Q-1", reason: "slots" } },
    ],
    spawned: [],
  },
};

describe("C3: started cards finish first", () => {
  test("a stopped Engineer that waits for the one slot keeps it: the ready card does not start", async () => {
    const w = world({ stoppedWaiter: true, slots: 1 });
    await w.pass();
    expect(w.spawned).not.toContain("P-1");
    expect(w.skips("fillSlots").filter((e) => e.project === "p")).toEqual([
      { project: "p", rule: "fillSlots", reason: "slot-wait" },
    ]);
  });

  test("a stopped card whose condition holds resumes before the ready card takes the one free slot", async () => {
    const w = world({ stoppedWaiter: true, slots: 2 });
    await w.pass();
    const resumed = w.store.eventsOfKind("session.resume").map((e) => e.data.session);
    expect(resumed).toEqual([sid(2)]);
    expect(w.spawned).not.toContain("P-1");
  });

  test("apart from the skip event and tick.run, the events and spawns equal those of the base commit", async () => {
    const fixture = BASE;
    const worlds: [string, Opts][] = [
      ["wait", { stoppedWaiter: true, slots: 1 }],
      ["resume", { stoppedWaiter: true, slots: 2 }],
    ];
    for (const [name, opts] of worlds) {
      const w = world(opts);
      await w.pass();
      expect(JSON.stringify({ events: trace(w), spawned: w.spawned })).toBe(
        JSON.stringify(fixture[name]),
      );
    }
  });
});

describe("C4: one tick.run for each project, with both phases counted", () => {
  const runs = (w: ReturnType<typeof world>) => w.store.eventsOfKind("tick.run");

  test("one tick.run for each project in a pass", async () => {
    const w = world();
    await w.pass();
    expect(
      runs(w)
        .map((e) => e.data.project)
        .sort(),
    ).toEqual(["p", "q"]);
  });

  test("a budget that ends between the phases still writes one tick.run for each project", async () => {
    const w = world({ spendAt: "fillSlots:q" });
    await w.pass();
    expect(
      runs(w)
        .map((e) => e.data.project)
        .sort(),
    ).toEqual(["p", "q"]);
  });

  test("a project the budget has cut before its start still records a budget-ended skip and one tick.run", async () => {
    const w = world({ spendAt: "fillSlots:p" });
    await w.pass();
    expect(w.skips("fillSlots").filter((e) => e.project === "q")).toEqual([
      { project: "q", rule: "fillSlots", reason: "budget-ended" },
    ]);
    expect(
      runs(w)
        .map((e) => e.data.project)
        .sort(),
    ).toEqual(["p", "q"]);
    expect(w.scans).toEqual(["p"]);
  });

  test("the maintenance phase does not scan again", async () => {
    const w = world();
    await w.pass();
    expect([...w.scans].sort()).toEqual(["p", "q"]);
  });

  test("a failed scan is one tick.error and the other rules and the maintenance phase still run", async () => {
    const w = world({ scanFails: true });
    await w.pass();
    const errors = w.store.eventsOfKind("tick.error").filter((e) => e.data.stage === "scan");
    expect(errors).toHaveLength(2);
    expect(w.count("closeoutHandoff", "p")).toBe(1);
    const pRun = runs(w).find((e) => e.data.project === "p");
    expect(pRun?.data.errors).toBe(1);
  });
});
