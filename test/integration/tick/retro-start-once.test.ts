/** A retro start the pass stopped waiting for is found again; a devd-updated refusal costs no try. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { DEVD_UPDATED_REFUSAL } from "../../../src/sessions/versions.ts";
import { TickCallError } from "../../../src/tick/calls.ts";
import {
  type RetroDeps,
  retroGateStep,
  retroSolverStep,
  retroStep,
} from "../../../src/tick/retro.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { fixture } from "../../helpers/retro-fixture.parser.ts";
import { loadRetroFixture } from "../../helpers/retro-store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;
const SOLVER_DAY = Date.UTC(2026, 11, 11, 12);
const STATES = [
  { id: "s-backlog", name: "Backlog", type: "backlog" },
  { id: "s-todo", name: "Todo", type: "unstarted" },
  { id: "s-started", name: "In Progress", type: "started" },
  { id: "s-done", name: "Done", type: "completed" },
];

type Reply = "late" | "updated" | "refused" | "ok";

function config(): Config {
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
    em: { timezone: "UTC", quiet_start: "01:00", quiet_end: "02:00" },
    retro: { enabled: true, hour: 0 },
    models: { retro: "claude-opus-5-5" },
  });
}

/** A spawn that answers by script: `late` stores the session, then the pass gives up waiting. */
function rig(store: Store, clock: FakeClock, home: string, replies: Reply[]) {
  const spawns: string[] = [];
  const failures: string[] = [];
  const fake = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: fake });
  const ctx: RetroDeps = {
    config: config(),
    store,
    env: { HOME: home, DEVD_HOME: home, KEY: "k" },
    spawn: async (argv) => {
      spawns.push(argv.join(" "));
      const reply = replies.shift() ?? "ok";
      const period = argv[argv.indexOf("--period") + 1] ?? "";
      if (reply === "late" || reply === "ok")
        store.insertSession({
          session_id: `s-${spawns.length}`,
          name: `retro:${period}`,
          role: "retro",
          card_id: null,
          project: null,
          machine: "hq",
          runtime: "fake",
          handle: "h",
          cwd: "/w",
          status: "running",
          started_at: clock.now(),
        });
      if (reply === "late") throw new TickCallError("the pass budget ended", true);
      if (reply === "updated")
        return {
          exitCode: 1,
          stdout: "",
          stderr: `${DEVD_UPDATED_REFUSAL} on PATH is 2, running 1`,
        };
      if (reply === "refused") return { exitCode: 1, stdout: "", stderr: "refused" };
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    stop: async () => null,
    fail: (f) => failures.push(f),
    filing: {
      review: async () => {
        throw new Error("no review expected");
      },
      tracker: factory,
      clock,
    },
  };
  return { ctx, spawns, failures };
}

function daily(replies: Reply[]) {
  const home = tempDir();
  const store = loadRetroFixture(join(home, "devd.db"), fixture);
  const clock = new FakeClock(fixture.end);
  return { store, clock, ...rig(store, clock, home, replies) };
}

function solver(replies: Reply[]) {
  const home = tempDir();
  const clock = new FakeClock(SOLVER_DAY);
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const problem = store.appendEvent("retro.problem", {
    period: "2026-12-11",
    measure: "m",
    name: "m",
    value: 9,
    threshold: 1,
    direction: "upper",
    end: "2026-12-11",
    evidence: [],
  });
  return { store, clock, problem, ...rig(store, clock, home, replies) };
}

const starts = (s: Store, kind: string) => s.eventsOfKind(kind);

describe("late start", () => {
  test("a daily start that the pass stopped waiting for is not started again", async () => {
    const w = daily(["late"]);
    await retroStep(w.ctx, w.clock.now());
    expect(w.spawns).toHaveLength(1);
    expect(starts(w.store, "retro.start")).toHaveLength(0);
    expect(starts(w.store, "retro.start-failed")).toHaveLength(0);
    const row = w.store.listSessions().find((r) => r.name.startsWith("retro:"));
    w.clock.advance(HOUR / 4);
    await retroStep(w.ctx, w.clock.now());
    expect(w.spawns).toHaveLength(1);
    expect(starts(w.store, "retro.start")).toHaveLength(1);
    expect(starts(w.store, "retro.start")[0]?.data.started_at).toBe(row?.started_at);
  });

  test("a session that ended is still the start of the period", async () => {
    const w = daily(["late"]);
    await retroStep(w.ctx, w.clock.now());
    const row = w.store.listSessions().find((r) => r.name.startsWith("retro:"));
    if (row === undefined) throw new Error("no session");
    w.store.recordSessionExit(row.session_id, "done");
    w.clock.advance(HOUR / 4);
    await retroStep(w.ctx, w.clock.now());
    expect(w.spawns).toHaveLength(1);
    expect(starts(w.store, "retro.start")).toHaveLength(1);
  });

  test("a session left pending by a failed start does not count", async () => {
    const w = daily([]);
    const period = "2026-12-08";
    w.store.insertSession({
      session_id: "s-pending",
      name: `retro:${period}`,
      role: "retro",
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "pending",
      handle: "pending",
      cwd: "/w",
      status: "running",
      started_at: w.clock.now() - 1,
    });
    await retroStep(w.ctx, w.clock.now());
    expect(w.spawns).toHaveLength(1);
  });

  test("a first solver start is found again", async () => {
    const w = solver(["late"]);
    await retroSolverStep(w.ctx, w.clock.now());
    expect(w.spawns).toHaveLength(1);
    expect(starts(w.store, "retro.solver-start")).toHaveLength(0);
    w.store.recordSessionExit("s-1", "done");
    w.clock.advance(HOUR);
    await retroSolverStep(w.ctx, w.clock.now());
    expect(w.spawns).toHaveLength(1);
    const got = starts(w.store, "retro.solver-start");
    expect(got).toHaveLength(1);
    expect(got[0]?.data.round).toBe(1);
  });

  test("a first solver start is found again while its session runs", async () => {
    const w = solver(["late"]);
    await retroSolverStep(w.ctx, w.clock.now());
    expect(w.spawns).toHaveLength(1);
    expect(starts(w.store, "retro.solver-start")).toHaveLength(0);
    w.clock.advance(HOUR);
    await retroSolverStep(w.ctx, w.clock.now());
    expect(w.spawns).toHaveLength(1);
    const got = starts(w.store, "retro.solver-start");
    expect(got).toHaveLength(1);
    expect(got[0]?.data.round).toBe(1);
  });

  test("a second solver round counts only a session after the previous round", async () => {
    const w = solver([]);
    const name = `retro:2026-12-11-p${w.problem}`;
    w.store.insertSession({
      session_id: "s-old",
      name,
      role: "retro",
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "fake",
      handle: "h",
      cwd: "/w",
      status: "gone",
      started_at: w.clock.now() - 1000,
    });
    w.store.appendEvent("retro.solver-start", {
      problem: w.problem,
      session: name,
      file: "/f",
      date: "2026-12-11",
      round: 1,
    });
    const proposal = w.store.appendEvent("retro.proposal", {
      problem: w.problem,
      text: "T\nb",
      type: "tactical",
    });
    w.store.appendEvent("retro.review", {
      problem: w.problem,
      round: 1,
      proposal,
      verdict: "FAIL",
      findings: "fix it",
      existing_card: null,
    });
    w.clock.advance(1000);
    // Only the old session exists: round 2 starts one.
    await retroGateStep(w.ctx, w.clock.now());
    expect(w.spawns).toHaveLength(1);
  });

  test("a second solver round finds the late session of its own round", async () => {
    const w = solver(["late"]);
    const name = `retro:2026-12-11-p${w.problem}`;
    w.store.appendEvent("retro.solver-start", {
      problem: w.problem,
      session: name,
      file: "/f",
      date: "2026-12-11",
      round: 1,
    });
    const proposal = w.store.appendEvent("retro.proposal", {
      problem: w.problem,
      text: "T\nb",
      type: "tactical",
    });
    w.store.appendEvent("retro.review", {
      problem: w.problem,
      round: 1,
      proposal,
      verdict: "FAIL",
      findings: "fix it",
      existing_card: null,
    });
    w.clock.advance(1000);
    await retroGateStep(w.ctx, w.clock.now());
    expect(w.spawns).toHaveLength(1);
    w.store.recordSessionExit("s-1", "done");
    w.clock.advance(HOUR);
    await retroGateStep(w.ctx, w.clock.now());
    expect(w.spawns).toHaveLength(1);
    const got = starts(w.store, "retro.solver-start").filter((e) => e.data.round === 2);
    expect(got).toHaveLength(1);
  });

  test("a second solver round finds the late session of its own round while it runs", async () => {
    const w = solver(["late"]);
    const name = `retro:2026-12-11-p${w.problem}`;
    w.store.appendEvent("retro.solver-start", {
      problem: w.problem,
      session: name,
      file: "/f",
      date: "2026-12-11",
      round: 1,
    });
    const proposal = w.store.appendEvent("retro.proposal", {
      problem: w.problem,
      text: "T\nb",
      type: "tactical",
    });
    w.store.appendEvent("retro.review", {
      problem: w.problem,
      round: 1,
      proposal,
      verdict: "FAIL",
      findings: "fix it",
      existing_card: null,
    });
    w.clock.advance(1000);
    await retroGateStep(w.ctx, w.clock.now());
    expect(w.spawns).toHaveLength(1);
    w.clock.advance(HOUR);
    await retroGateStep(w.ctx, w.clock.now());
    expect(w.spawns).toHaveLength(1);
    const got = starts(w.store, "retro.solver-start").filter((e) => e.data.round === 2);
    expect(got).toHaveLength(1);
  });
});

describe("devd was updated", () => {
  test("the daily start costs no try and the next pass starts it", async () => {
    const w = daily(["updated", "ok"]);
    await retroStep(w.ctx, w.clock.now());
    expect(starts(w.store, "retro.start-failed")).toHaveLength(0);
    expect(w.failures).toEqual([]);
    await retroStep(w.ctx, w.clock.now());
    expect(w.spawns).toHaveLength(2);
    expect(starts(w.store, "retro.start")).toHaveLength(1);
  });

  test("another refusal still stores one failed try", async () => {
    const w = daily(["refused"]);
    await retroStep(w.ctx, w.clock.now());
    expect(starts(w.store, "retro.start-failed")).toHaveLength(1);
    expect(w.failures).toHaveLength(1);
  });

  test("a solver start costs no try and the next pass starts it", async () => {
    const w = solver(["updated", "ok"]);
    await retroSolverStep(w.ctx, w.clock.now());
    expect(starts(w.store, "retro.start-failed")).toHaveLength(0);
    expect(w.failures).toEqual([]);
    await retroSolverStep(w.ctx, w.clock.now());
    expect(w.spawns).toHaveLength(2);
    expect(starts(w.store, "retro.solver-start")).toHaveLength(1);
  });

  test("another solver refusal still stores one failed try", async () => {
    const w = solver(["refused"]);
    await retroSolverStep(w.ctx, w.clock.now());
    expect(starts(w.store, "retro.start-failed")).toHaveLength(1);
  });
});
