import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import type {
  PaneReading,
  SessionError,
  SessionRef,
  StopOutcome,
} from "../../../src/sessions/runner.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-000000000001";
const T0 = 1_800_000_000_000;
const never = (what: string) => () => {
  throw new Error(`never reaches ${what}`);
};
const empty = { exitCode: 0, stdout: "", stderr: "" };
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Turns until `cond` holds or `turns` event-loop turns pass; the caller asserts on the outcome. */
async function until(cond: () => boolean, turns: number): Promise<void> {
  for (let i = 0; i < turns && !cond(); i++) await turn();
}

/** A worker whose first `stop` never settles inside the test; later stops answer when `answers` is set. */
class LoadedWorker extends StubRunner {
  calls = 0;
  answers = false;
  override async activity(): Promise<Result<PaneReading, SessionError>> {
    return ok({ quiet_s: 0, tool_running: false });
  }
  override async idle(): Promise<Result<number, SessionError>> {
    return ok(400);
  }
  override async pane(): Promise<Result<string, SessionError>> {
    return ok("line\n");
  }
  override async stop(s: SessionRef): Promise<Result<StopOutcome, SessionError>> {
    this.calls++;
    if (!this.answers) return new Promise<never>(() => {});
    return super.stop(s);
  }
}

async function setup() {
  const dir = tempDir("devd-stop-not-blocking-");
  const clock = new FakeClock(T0);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const runner = new LoadedWorker();
  store.insertSession({
    session_id: ID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "w1",
    runtime: "fake",
    handle: ID,
    cwd: dir,
    status: "running",
    started_at: T0 - 3_600_000,
  });
  runner.status_.set(ID, "running");
  const life: LifecycleDeps = {
    store,
    clock,
    runner,
    runnerFor: () => runner,
    lockDir: join(dir, "locks"),
    rolesDir: join(dir, "roles"),
  };
  const deps: CliDeps = {
    clock,
    env: { HOME: dir },
    cwd: dir,
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: never("a tracker"),
    reviewer: never("a reviewer"),
    verifyResults: storedVerifyResults,
    runner: never("a session"),
    git: gitRunner,
    codeHost: never("a code host"),
    readStdin: async () => "",
    tick: {
      seams: {
        scan: async () => ({ ...empty, stdout: JSON.stringify({ rows: [] }) }),
        raiseCap: async () => empty,
        spawn: async () => empty,
        worker: {
          live: async () => ok({ result: "ok", sessions: [], foreign: [], load1: 6, cores: 4 }),
          stopUnit: async () => ok({ result: "stopped", session_id: "s" }),
        },
        tell: async () => empty,
      },
    },
  };
  const config = {
    machines: { hq: { slots: 3 }, w1: { slots: 2 } },
    projects: { p1: { repo: "/r/p1" } },
  };
  /** One real tick pass; only 2 s of fake time pass, far below the 30 s call deadline. */
  const pass = async () => {
    const before = store.eventsOfKind("tick.run").length;
    const calls = runner.calls;
    let finished = false;
    void tickPass(deps, config, life, main).then(
      () => {
        finished = true;
      },
      (e: unknown) => {
        throw e;
      },
    );
    // Wait by condition, by event-loop turns, so a loaded host cannot cut the pass short.
    await until(() => runner.calls > calls, 200_000);
    clock.advance(2_000);
    await until(() => finished, 5_000);
    return { finished, later: store.eventsOfKind("tick.run").length - before };
  };
  return { store, runner, clock, pass };
}

describe("a stop on a loaded worker", () => {
  test("the pass runs its later steps while the stop is pending", async () => {
    const t = await setup();
    const p = await t.pass();
    expect(p.finished).toBe(true);
    // The step after the stop ran: the project's pass wrote its record.
    expect(p.later).toBe(1);
    expect(t.clock.now() - T0).toBeLessThan(3_000);
    expect(t.runner.calls).toBe(1);
    // No path but the stop path changes the row: it is still running.
    expect(t.store.getSession(ID)?.status).toBe("running");
    expect(t.store.eventsOfKind("tick.error")).toEqual([]);
  });

  test("the stop is made again on the next pass and ends the session once", async () => {
    const t = await setup();
    await t.pass();
    await t.pass();
    expect(t.runner.calls).toBe(2);
    expect(t.store.getSession(ID)?.status).toBe("running");
    t.runner.answers = true;
    const p = await t.pass();
    expect(p.finished).toBe(true);
    expect(t.runner.calls).toBe(3);
    expect(t.store.getSession(ID)).toMatchObject({ status: "gone", exit_reason: "stop" });
    expect(t.store.eventsOfKind("session.exit")).toHaveLength(1);
  });
});
