import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { exit, type LifecycleDeps, stopSessionLocked } from "../../../src/sessions/lifecycle.ts";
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
  failing = new Set<string>();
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
    if (this.failing.has(s.sessionId)) return err({ kind: "stop-failed", detail: "refused" });
    if (!this.answers) return new Promise<never>(() => {});
    return super.stop(s);
  }
}

async function setup() {
  const dir = tempDir("devd-late-stop-");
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
  const addSession = (id: string) => {
    store.insertSession({
      session_id: id,
      name: `eng:${id.slice(-1)}`,
      role: "engineer",
      card_id: `A-${id.slice(-1)}`,
      project: "p1",
      machine: "w1",
      runtime: "fake",
      handle: id,
      cwd: dir,
      status: "running",
      started_at: T0 - 3_600_000,
    });
    runner.status_.set(id, "running");
  };
  return { store, runner, clock, pass, life, addSession };
}

const idOf = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const asked = (session: string) => ({
  session,
  reason: "stop",
  actor: "tick",
  stop_reason: "no progress",
  rule: "idle-stop",
  why: "no progress",
});

describe("a stop that answers too late", () => {
  test("the next pass records the reason of the first stop and does not resume", async () => {
    const t = await setup();
    await t.pass();
    const ask = t.store.eventsOfKind("session.stop-asked");
    expect(ask).toHaveLength(1);
    expect(t.store.getSession(ID)?.status).toBe("running");
    // The worker ends the process after the pass gave up on the answer.
    t.runner.status_.set(ID, "stopped");
    await t.pass();
    const exits = t.store.eventsOfKind("session.exit");
    expect(exits).toHaveLength(1);
    expect(exits[0]?.data).toMatchObject({
      // The tick stops with `by` set, as an in-time stop does: the event shows who.
      reason: ask[0]?.data.by,
      rule: ask[0]?.data.rule,
      why: ask[0]?.data.why,
    });
    expect(t.store.getSession(ID)).toMatchObject({
      status: "gone",
      exit_reason: "stop",
      stop_actor: ask[0]?.data.actor,
      stop_reason: ask[0]?.data.stop_reason,
    });
    expect(t.store.eventsOfKind("session.auto-resume")).toEqual([]);
  });

  test("only a request that counts gives the exit its reason", async () => {
    const t = await setup();
    const old = idOf(2);
    const failed = idOf(3);
    const none = idOf(4);
    const live = idOf(5);
    for (const id of [old, failed, none, live]) t.addSession(id);
    t.store.appendEvent("session.stop-asked", asked(old));
    t.store.appendEvent("session.resume", { session: old });
    // The worker answers in time that this stop failed: production code must void the request.
    t.runner.failing.add(failed);
    const stop = await stopSessionLocked(failed, t.life, "stop", "tick", "tick", {
      name: "idle-stop",
      why: "no progress",
    });
    expect(stop.ok).toBe(false);
    expect(
      t.store.eventsOfKind("session.stop-asked").filter((e) => e.data.session === failed),
    ).toHaveLength(1);
    t.store.appendEvent("session.stop-asked", asked(live));
    for (const id of [old, failed, none, live]) {
      t.runner.status_.set(id, "stopped");
      const row = t.store.getSession(id);
      if (row === null) throw new Error("no row");
      await exit(row, null, t.life);
    }
    const reasonOf = (id: string) => {
      const exits = t.store.eventsOfKind("session.exit").filter((e) => e.data.session === id);
      expect(exits).toHaveLength(1);
      return exits[0]?.data.reason;
    };
    expect(reasonOf(old)).toBeNull();
    expect(reasonOf(failed)).toBeNull();
    expect(reasonOf(none)).toBeNull();
    expect(reasonOf(live)).toBe("stop");
    expect(t.store.getSession(live)?.stop_actor).toBe("tick");
  });
});
