import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { type RetroDeps, retroGateStep, retroSolverStep } from "../../../src/tick/retro.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Loaded at run time, so a base without the new names fails by assertion, not at import.
const configMod = await import("../../../src/core/config.ts");
const callsMod = await import("../../../src/tick/calls.ts");
const { Config } = configMod;
type ConfigValue = ReturnType<typeof Config.parse>;
const { TickCallError, TickCalls } = callsMod;
const fixProjectOf = (c: ConfigValue): string | undefined => configMod.fixProjectOf?.(c);
const TICK_RETRO_MS = callsMod.TICK_RETRO_MS ?? 0;
const TICK_RETRO_READS = callsMod.TICK_RETRO_READS ?? 0;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const DAY1 = Date.UTC(2026, 11, 11, 12);

const STATES = [
  { id: "s-backlog", name: "Backlog", type: "backlog" },
  { id: "s-todo", name: "Todo", type: "unstarted" },
  { id: "s-started", name: "In Progress", type: "started" },
  { id: "s-done", name: "Done", type: "completed" },
];

function configOf(extra: Record<string, unknown> = {}, retro: Record<string, unknown> = {}) {
  return Config.parse({
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "KEY",
        states: {
          ready: "Todo",
          backlog: "Backlog",
          in_progress: "In Progress",
          in_review: "In Progress",
          done: "Done",
        },
      },
    },
    projects: { devd: { repo: "/r/o/devd", connection: "c" } },
    em: { timezone: "UTC" },
    retro: { enabled: true, hour: 0, ...retro },
    models: { retro: "claude-opus-5-5" },
    ...extra,
  });
}

type SpawnFn = (argv: readonly string[], n: number) => { exit: number } | Error;

function world(config: ConfigValue, onSpawn?: SpawnFn) {
  const home = tempDir();
  const clock = new FakeClock(DAY1);
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: fake });
  const spawns: (readonly string[])[] = [];
  const failures: string[] = [];
  let sessions = 0;
  const ctx: RetroDeps = {
    config,
    store,
    env: { HOME: home, DEVD_HOME: home, KEY: "k" },
    spawn: async (argv) => {
      spawns.push(argv);
      const got = onSpawn?.(argv, spawns.length) ?? { exit: 0 };
      if (got instanceof Error) throw got;
      if (got.exit === 0) {
        // The solver finishes at once and hands in a proposal.
        const period = argv[argv.indexOf("--period") + 1] ?? "";
        const problem = Number(period.split("-p")[1]);
        sessions += 1;
        store.insertSession({
          session_id: `solver-${sessions}`,
          name: `retro:${period}`,
          role: "retro",
          card_id: null,
          project: null,
          machine: "hq",
          runtime: "fake",
          handle: "h",
          cwd: "/w",
          status: "gone",
          started_at: 1,
        });
        store.appendEvent("retro.proposal", {
          problem,
          text: `Fix ${problem}\nbody`,
          type: "tactical",
        });
      }
      return { exitCode: got.exit, stdout: "", stderr: got.exit === 0 ? "" : "refused" };
    },
    stop: async () => null,
    fail: (f) => failures.push(f),
    filing: {
      review: async () => ({
        ok: true,
        verdict: "PASS",
        answer: "cause",
        reason: "the cause is named",
        findings: "",
        existing_card: null,
      }),
      tracker: factory,
      clock,
    },
  };
  const problem = (measure: string): number =>
    store.appendEvent("retro.problem", {
      period: "2026-12-11",
      measure,
      name: measure,
      value: 9,
      threshold: 1,
      direction: "upper",
      end: "2026-12-11",
      evidence: [],
    });
  const pass = async () => {
    await retroSolverStep(ctx, clock.now());
    await retroGateStep(ctx, clock.now());
  };
  const count = (kind: string) => store.eventsOfKind(kind).length;
  const creates = () => fake.calls.filter((c) => c.op === "createCard").length;
  return { ctx, store, clock, spawns, failures, problem, pass, count, creates };
}

const solverFailures = (w: ReturnType<typeof world>) =>
  w.store.eventsOfKind("retro.start-failed").filter((e) => e.data.kind === "solver");

describe("the retro share of the tick budget", () => {
  test("a step with its own share still runs a call after the rows share is spent", async () => {
    const clock = new FakeClock(DAY1);
    const calls = new TickCalls(clock, { rowsMs: 1_000 });
    calls.holdBack(1);
    clock.advance(5_000);
    expect(calls.ended()).toBe(true);
    await expect(calls.call("spawn", async () => 1)).rejects.toThrow("share of the budget");
    const got = await calls.withOwnShare(TICK_RETRO_MS, TICK_RETRO_READS, () =>
      calls.call("spawn", async () => 1).catch((e: Error) => e.message),
    );
    expect(TICK_RETRO_MS).toBe(30_000);
    expect(got).toBe(1);
  });

  test("a held-back pass time does not refuse a call in its own share", async () => {
    const clock = new FakeClock(DAY1);
    const calls = new TickCalls(clock);
    // The share keeps the held-back time as a floor, so the held-back time stays below the pass.
    calls.holdBack(10_000);
    clock.advance(46_000);
    expect(calls.ended()).toBe(true);
    const got = await calls.withOwnShare(TICK_RETRO_MS, TICK_RETRO_READS, () =>
      calls.call("spawn", async () => 2).catch((e: Error) => e.message),
    );
    expect(got).toBe(2);
  });
});

describe("the tries of a solver start", () => {
  test("a budget refusal writes no failure and the next pass starts the solver", async () => {
    const w = world(configOf(), (_a, n) =>
      n <= 3
        ? new TickCallError("spawn: the tick's share of the budget has ended", true)
        : { exit: 0 },
    );
    w.problem("m1");
    for (let i = 0; i < 4; i++) await w.pass();
    expect(solverFailures(w)).toHaveLength(0);
    expect(w.count("retro.solver-start")).toBe(1);
    expect(w.spawns).toHaveLength(4);
    expect(w.spawns[3]?.slice(0, 4)).toEqual([
      "spawn",
      "retro",
      "--period",
      expect.stringMatching(/-p\d+$/),
    ]);
    expect(w.spawns[3]?.[4]).toBe("--prompt");
  });

  test("a pass budget refusal writes no failure either", async () => {
    const w = world(configOf(), () => new TickCallError("spawn: the pass budget has ended", true));
    w.problem("m1");
    await w.pass();
    expect(w.spawns).toHaveLength(1);
    expect(solverFailures(w)).toHaveLength(0);
  });

  test("three ordinary failures of problem A end its day and problem B starts", async () => {
    let aId = -1;
    const w = world(configOf(), (argv) =>
      argv.some((a) => a.endsWith(`-p${aId}`)) ? { exit: 1 } : { exit: 0 },
    );
    aId = w.problem("a");
    const bId = w.problem("b");
    for (let i = 0; i < 4; i++) await w.pass();
    expect(solverFailures(w)).toHaveLength(3);
    expect(solverFailures(w).every((e) => e.data.problem === aId)).toBe(true);
    expect(w.spawns).toHaveLength(4);
    expect(w.store.eventsOfKind("retro.solver-start").map((e) => e.data.problem)).toEqual([bId]);
  });

  test("a restart refused for budget writes no failure and the next gate pass restarts", async () => {
    const w = world(configOf(), (_a, n) =>
      n === 1
        ? new TickCallError("spawn: the tick's share of the budget has ended", true)
        : { exit: 0 },
    );
    const id = w.problem("m1");
    const proposal = w.store.appendEvent("retro.proposal", {
      problem: id,
      text: "T\nb",
      type: "tactical",
    });
    w.store.appendEvent("retro.solver-start", {
      problem: id,
      session: `retro:2026-12-11-p${id}`,
      file: "/f",
      date: "2026-12-11",
      round: 1,
    });
    w.store.appendEvent("retro.review", {
      problem: id,
      proposal,
      round: 1,
      answer: "symptom",
      reason: "r",
      verdict: "FAIL",
      findings: "fix it",
      existing_card: null,
      question: "q",
    });
    await retroGateStep(w.ctx, w.clock.now());
    expect(solverFailures(w)).toHaveLength(0);
    expect(w.count("retro.solver-start")).toBe(1);
    await retroGateStep(w.ctx, w.clock.now());
    expect(w.count("retro.solver-start")).toBe(2);
  });
});

describe("the project of the fix cards", () => {
  test("fixProjectOf prefers the key, then devd, else nothing", () => {
    expect(fixProjectOf(configOf({}, { fix_project: "other" }))).toBe("other");
    expect(fixProjectOf(configOf())).toBe("devd");
    expect(fixProjectOf(configOf({ projects: {} }))).toBeUndefined();
  });

  async function seedPassed(w: ReturnType<typeof world>) {
    const id = w.problem("m1");
    const proposal = w.store.appendEvent("retro.proposal", {
      problem: id,
      text: "T\nb",
      type: "tactical",
    });
    w.store.appendEvent("retro.review", {
      problem: id,
      proposal,
      round: 1,
      answer: "cause",
      reason: "r",
      verdict: "PASS",
      findings: "",
      existing_card: null,
      question: "q",
    });
    return id;
  }

  test("with no key and a project devd, one card is filed there", async () => {
    const w = world(configOf());
    const id = await seedPassed(w);
    await retroGateStep(w.ctx, w.clock.now());
    const closed = w.store.eventsOfKind("retro.card").filter((e) => e.data.problem === id);
    expect(closed.map((e) => e.data.state)).toEqual(["filed"]);
    expect(w.creates()).toBe(1);
  });

  test("with neither, nothing is filed and the EM gets the message", async () => {
    const w = world(configOf({ projects: {} }));
    const id = await seedPassed(w);
    await retroGateStep(w.ctx, w.clock.now());
    const closed = w.store.eventsOfKind("retro.card").filter((e) => e.data.problem === id);
    expect(closed.map((e) => e.data.state)).toEqual(["no-project"]);
    expect(w.creates()).toBe(0);
    expect(w.store.messagesOf(["em"]).some((m) => m.text.includes("retro.fix_project"))).toBe(true);
  });

  test("a problem closed no-project is filed once devd resolves, and only once", async () => {
    const w = world(configOf());
    const id = await seedPassed(w);
    w.store.appendEvent("retro.card", { problem: id, state: "no-project" });
    await retroGateStep(w.ctx, w.clock.now());
    await retroGateStep(w.ctx, w.clock.now());
    expect(w.creates()).toBe(1);
    expect(w.store.eventsOfKind("retro.card").map((e) => e.data.state)).toEqual([
      "no-project",
      "filed",
    ]);
  });
});

describe("the solver pick", () => {
  test("a problem that has a proposal gets no solver start", async () => {
    const w = world(configOf());
    const id = w.problem("a");
    w.store.appendEvent("retro.proposal", { problem: id, text: "T\nb", type: "tactical" });
    await retroSolverStep(w.ctx, w.clock.now());
    expect(w.spawns).toHaveLength(0);
  });
});

describe("the solver starts of a day", () => {
  test("5 problems take 3 starts on day 1 and 2 on day 2", async () => {
    const w = world(configOf());
    for (const m of ["a", "b", "c", "d", "e"]) w.problem(m);
    for (let i = 0; i < 6; i++) await w.pass();
    expect(w.count("retro.solver-start")).toBe(3);
    expect(w.store.eventsOfKind("retro.card").filter((e) => e.data.state === "filed")).toHaveLength(
      3,
    );
    w.clock.advance(DAY);
    for (let i = 0; i < 6; i++) await w.pass();
    expect(w.count("retro.solver-start")).toBe(5);
    expect(w.store.eventsOfKind("retro.card").filter((e) => e.data.state === "filed")).toHaveLength(
      5,
    );
  });
});
