import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { openSessionDeps } from "../../../src/cli/sessions.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { SessionError, SessionRunner } from "../../../src/sessions/runner.ts";
import { newTally, type TickCtx, tickProject } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { tempDir } from "../../helpers/tmp.ts";

const V = "0.8.24";
const OUT = join(tempDir(), "matrix", "0.8.24-a1.txt");
const MIN = 60_000;
const never = () => {
  throw new Error("never reached");
};

/** A runner whose only live call is `detach`. */
class DetachRunner implements SessionRunner {
  async detach(): Promise<Result<void, SessionError>> {
    return ok(undefined);
  }
  pane = never;
  activity = never;
  start = never;
  resume = never;
  stop = never;
  status = never;
  usage = never;
  buckets = never;
  idle = never;
  machineSessions = never;
  outsideWork = never;
  once = never;
  sendKeys = never;
}

function rig() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const path = join(home, ".devd", "config.json");
  writeFileSync(
    path,
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      machines: { hq: { slots: 4 } },
      projects: { p: { repo: "/r/devd" } },
      tick: { release_project: "p", matrix: true },
    }),
  );
  const loaded = loadConfig(path);
  if (!loaded.ok) throw new Error("config refused");
  const config = loaded.value;
  const clock = new FakeClock(1_000_000);
  const deps: CliDeps = {
    clock,
    env: { HOME: home },
    cwd: "/nonexistent",
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: never,
    reviewer: never,
    verifyResults: storedVerifyResults,
    runner: never,
    git: gitRunner,
    codeHost: never,
    readStdin: async () => "",
  };
  // Each open is a tick instance with its own store handle on the same database.
  const open = () => {
    const life = openSessionDeps({ ...deps, runner: () => new DetachRunner() }, "tick");
    if (!life.ok) throw new Error(life.error);
    return life.value;
  };
  const store = open().store;
  const told: string[][] = [];
  const mode = { throws: false };
  const tick = async (restart = false) => {
    const life = restart ? open() : { ...open(), store };
    const no = async () => ({ exitCode: 1, stdout: "", stderr: "" });
    const ctx: TickCtx = {
      config,
      tracker: never,
      unlocked: (body) => body(),
      lockLost: null,
      store: life.store,
      life,
      version: V,
      env: {},
      seams: { scan: no, raiseCap: no, spawn: no, worker: { live: never, stopUnit: never } },
      escalation: { to: ["tl"], afterTicks: 3 },
      tell: async (argv) => {
        // The EM tell of a repeated tick.error is not under test here.
        if (argv[1] === "em") return { exitCode: 0, stdout: "", stderr: "" };
        expect(life.store.eventsOfKind("tick.matrix-notice").length).toBeGreaterThan(0);
        told.push([...argv]);
        if (mode.throws) throw new Error("tell down");
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      tally: newTally(),
      resumed: { landed: false },
      failed: false,
    };
    await tickProject("p", ctx, produceRules);
  };
  const attempt = (id = "a1", version = V) =>
    store.appendEvent("tick.matrix-attempt", { version, attempt: id });
  const launch = (error: string | null, id = "a1") =>
    store.appendEvent("tick.matrix-launch", { attempt: id, launched: error === null, error });
  const run = (o: Record<string, unknown> = {}) =>
    store.appendEvent("matrix.run", {
      version: V,
      attempt: "a1",
      passed: 7,
      failed: 1,
      exit: 1,
      output: OUT,
      ...o,
    });
  const lines = () => told.map((t) => t[2]);
  const notices = () => store.eventsOfKind("tick.matrix-notice").length;
  return { store, clock, mode, tick, attempt, launch, run, told, lines, notices };
}

const RUN = `matrix ${V}: 7 of 8 cases passed; output ${OUT}`;
const LAUNCH = `matrix ${V}: no result (launch failed: spawn failed); output none`;
const TIMEOUT = `matrix ${V}: no result (timed out); output none`;

describe("the matrix notice", () => {
  test("a result is told once to the TL, also after a restart", async () => {
    const r = rig();
    r.attempt();
    r.run();
    await r.tick();
    await r.tick();
    await r.tick(true);
    expect(r.told).toEqual([["tell", "tl:p", RUN]]);
    expect(r.notices()).toBe(1);
  });

  test("a launch error is told once, also after a restart", async () => {
    const r = rig();
    r.attempt();
    r.launch("spawn failed");
    await r.tick();
    await r.tick(true);
    expect(r.lines()).toEqual([LAUNCH]);
    expect(r.notices()).toBe(1);
  });

  test("a silent attempt is told at 30 minutes, not before", async () => {
    const r = rig();
    r.attempt();
    r.launch(null);
    r.clock.advance(30 * MIN - 1000);
    await r.tick();
    expect(r.told).toEqual([]);
    r.clock.advance(1000);
    await r.tick();
    await r.tick(true);
    expect(r.lines()).toEqual([TIMEOUT]);
  });

  test("a result of another version or attempt, or of an unlaunched attempt, tells nothing", async () => {
    const r = rig();
    r.attempt();
    r.run({ version: "0.8.25" });
    r.run({ attempt: "a2" });
    await r.tick();
    expect(r.told).toEqual([]);
    expect(r.notices()).toBe(0);
  });

  test("a tell that throws leaves the notice and is not repeated", async () => {
    const r = rig();
    r.attempt();
    r.run();
    r.mode.throws = true;
    await r.tick();
    r.mode.throws = false;
    await r.tick();
    await r.tick(true);
    expect(r.told).toHaveLength(1);
    expect(r.notices()).toBe(1);
  });

  test("a restart before the tell sends the one tell", async () => {
    const cases: [(r: ReturnType<typeof rig>) => unknown, string][] = [
      [(r) => r.run(), RUN],
      [(r) => r.launch("spawn failed"), LAUNCH],
      [(r) => r.clock.advance(30 * MIN), TIMEOUT],
    ];
    for (const [setup, line] of cases) {
      const r = rig();
      r.attempt();
      setup(r);
      await r.tick(true);
      await r.tick(true);
      expect(r.lines()).toEqual([line]);
    }
  });

  test("a late result after the timeout tell sends nothing", async () => {
    const r = rig();
    r.attempt();
    r.clock.advance(30 * MIN);
    await r.tick();
    r.run();
    await r.tick();
    expect(r.lines()).toEqual([TIMEOUT]);
    expect(r.notices()).toBe(1);
  });

  test("a result and a timeout in one pass give the result", async () => {
    const r = rig();
    r.attempt();
    r.clock.advance(31 * MIN);
    r.run();
    await r.tick();
    expect(r.lines()).toEqual([RUN]);
  });

  test("a launch error wins over a result for the same attempt", async () => {
    const r = rig();
    r.attempt();
    r.launch("spawn failed");
    r.run();
    await r.tick();
    expect(r.lines()).toEqual([LAUNCH]);
    expect(r.notices()).toBe(1);
  });

  test("the first event to close the attempt wins over a later launch error", async () => {
    const r = rig();
    r.attempt();
    r.run();
    r.launch("spawn failed");
    await r.tick();
    expect(r.lines()).toEqual([RUN]);
  });

  test("counts read: all pass, zero and no pass", async () => {
    const cases: [number, number, string][] = [
      [8, 0, "8 of 8"],
      [0, 0, "0 of 0"],
      [0, 8, "0 of 8"],
    ];
    for (const [passed, failed, text] of cases) {
      const r = rig();
      r.attempt();
      r.run({ passed, failed });
      await r.tick();
      expect(r.lines()).toEqual([`matrix ${V}: ${text} cases passed; output ${OUT}`]);
    }
  });

  test("a result of an attempt that was never launched tells nothing", async () => {
    const r = rig();
    r.run();
    await r.tick();
    expect(r.told).toEqual([]);
    expect(r.notices()).toBe(0);
  });
});
