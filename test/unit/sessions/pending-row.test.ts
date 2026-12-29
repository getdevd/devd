import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import { PENDING_ROW_RUNTIME, Store } from "../../../src/core/store.ts";
import { findGone } from "../../../src/sessions/gone-check.ts";
import {
  type LifecycleDeps,
  refreshSessions,
  resumeSession,
} from "../../../src/sessions/lifecycle.ts";
import * as refModule from "../../../src/sessions/ref.ts";
import type { SessionRef } from "../../../src/sessions/runner.ts";
import type { SpawnError, Spawned } from "../../../src/sessions/spawn.ts";
import * as spawnModule from "../../../src/sessions/spawn.ts";
import { endDeadRows } from "../../../src/tick/dead-rows.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-0000000000d1";
const MINUTE = 60_000;
/** Read from the module: a base without it fails by assertion in the tests that need it. */
const GRACE_MS: number = refModule.LAUNCH_GRACE_MS ?? 5 * MINUTE;

/** A runner whose unit is active only when the test says so; it records each stop. */
class Unit extends StubRunner {
  override async scan(sessions: readonly SessionRef[]) {
    return ok(
      sessions.map((s) => ({
        sessionId: s.sessionId,
        status: ok(this.status_.get(s.sessionId) ?? "stopped"),
        pane: ok("text"),
      })),
    );
  }
}

/** A running HQ Engineer row with runtime and handle `pending`, started `ageMs` ago. */
function rig(ageMs: number, unitActive: boolean) {
  const clock = new FakeClock(1_700_000_000_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const runner = new Unit();
  if (unitActive) runner.status_.set(ID, "running");
  store.insertSession({
    session_id: ID,
    name: "eng:P-1",
    role: "engineer",
    card_id: "P-1",
    project: "p",
    machine: "hq",
    runtime: PENDING_ROW_RUNTIME,
    handle: "pending",
    cwd: "/w",
    status: "running",
    started_at: clock.now() - ageMs,
  });
  const life: LifecycleDeps = {
    store,
    clock,
    runner,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
  };
  const none = async () => ({ exitCode: 0, stdout: "", stderr: "" });
  const nowhere = async () => {
    throw new Error("no worker");
  };
  const ctx: TickCtx = {
    config: {},
    tracker: fakeFactory({}).factory,
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: {},
    seams: {
      scan: none,
      raiseCap: none,
      spawn: none,
      worker: { live: nowhere, stopUnit: nowhere },
    },
    escalation: { to: [], afterTicks: 1 },
    tell: none,
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const events = () => [
    ...store.eventsOfKind("session.exit"),
    ...store.eventsOfKind("session.gone-checked"),
  ];
  /** Every reader of a running row, once; the dead-row rule needs two ticks. */
  const readAll = async () => {
    const row = store.getSession(ID);
    if (row === null) throw new Error("no row");
    await refreshSessions(life);
    await resumeSession({ session: ID, message: undefined, env: {} }, life);
    await findGone([row], { runner, clock, logger: new MemoryLogger(clock) });
    for (let i = 0; i < 2; i++) {
      clock.advance(1_000);
      await endDeadRows(ctx);
    }
  };
  return { clock, store, runner, life, events, readAll };
}

describe("a row reserved by a local launch in flight", () => {
  test("is not ended by any reader within the launch grace", async () => {
    const r = rig(MINUTE, false);
    await r.readAll();
    expect(r.events()).toHaveLength(0);
    expect(r.store.getSession(ID)?.status).toBe("running");
  });

  test("a gone-check pass over a young pending row names no row", async () => {
    const r = rig(MINUTE, false);
    const row = r.store.getSession(ID);
    if (row === null) throw new Error("no row");
    const pass = await findGone([row], {
      runner: r.runner,
      clock: r.clock,
      logger: new MemoryLogger(r.clock),
    });
    expect(pass).toEqual({ ok: true, gone: [] });
  });

  test("stays running after the grace while its unit is active", async () => {
    const r = rig(GRACE_MS + MINUTE, true);
    await r.readAll();
    expect(r.events()).toHaveLength(0);
    expect(r.store.getSession(ID)?.status).toBe("running");
  });

  test("is read like any other row after the grace: no unit ends it once", async () => {
    const r = rig(GRACE_MS + MINUTE, false);
    await refreshSessions(r.life);
    expect(r.store.eventsOfKind("session.exit")).toHaveLength(1);
    expect(r.store.getSession(ID)?.status).toBe("gone");
  });

  test("a gone row inside the grace gets no gone-checked event", async () => {
    const r = rig(MINUTE, false);
    r.store.recordSessionExit(ID, null);
    r.store.appendEvent("card.done", { card: "P-1", session: ID });
    await refreshSessions(r.life);
    expect(r.store.eventsOfKind("session.gone-checked")).toHaveLength(0);
  });
});

describe("a start whose row write fails", () => {
  const session: SessionRef = { sessionId: ID, name: "eng:P-1", runtime: "claude", handle: "u" };
  const spawnError = (): SpawnError => ({
    kind: "session",
    error: { kind: "start-failed", detail: "database is locked" },
  });

  function failing(record: () => ReturnType<Parameters<typeof spawnModule.recordOrStop>[0]>) {
    expect(spawnModule.recordOrStop).toBeDefined();
    const r = rig(0, true);
    const deps = { store: r.store, runner: r.runner, clock: r.clock };
    return { r, run: () => spawnModule.recordOrStop(record, deps, session) };
  }

  test("a returned error stops the session once, drops the pending row and returns it", async () => {
    const f = failing(() => err(spawnError()));
    const res = await f.run();
    expect(res).toEqual(err(spawnError()));
    expect(f.r.runner.stops).toEqual([ID]);
    expect(f.r.store.getSession(ID)).toBeNull();
  });

  test("a recorded row is kept and nothing is stopped", async () => {
    const f = failing(() => ok<Spawned>({ address: "hq/eng:P-1", sessionId: ID }));
    expect((await f.run()).ok).toBe(true);
    expect(f.r.runner.stops).toEqual([]);
    expect(f.r.store.getSession(ID)).not.toBeNull();
  });

  test("the local start stops its launched session when the row write throws", async () => {
    const launched = "00000000-0000-4000-8000-0000000000e1";
    const r = rig(0, false);
    // The runner launches the session after the reservation, as the real runner does.
    r.runner.start = async (spec) => {
      spec?.beforeLaunch?.(launched);
      r.runner.status_.set(launched, "running");
      return ok({ sessionId: launched, name: "planner:t", runtime: "claude", handle: "u" });
    };
    const insert = r.store.insertSession.bind(r.store);
    r.store.insertSession = (row, ...rest) => {
      if (row.handle === "pending") return insert(row, ...rest);
      throw new Error("database is locked");
    };
    let thrown: unknown;
    const res = await spawnModule
      .spawnSession(
        {
          target: { role: "planner", project: "p1", topic: "t" },
          prompt: undefined,
          cwd: tempDir(),
          env: {},
          project: "p1",
          repo: null,
        },
        {
          store: r.store,
          runner: r.runner,
          clock: r.clock,
          logger: new MemoryLogger(r.clock),
          lockDir: tempDir(),
          rolesDir: tempDir(),
        },
      )
      .catch((e: unknown) => {
        thrown = e;
        return null;
      });
    expect(thrown).toBeUndefined();
    expect(res?.ok).toBe(false);
    expect(res !== null && !res.ok && JSON.stringify(res.error)).toContain("database is locked");
    expect(r.runner.stops).toEqual([launched]);
    expect(r.store.getSession(launched)).toBeNull();
  });
});
