import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { type ExitReason, type NewSession, Store } from "../../../src/core/store.ts";
import type { ExecOptions, Transport, TransportError } from "../../../src/remote/transport.ts";
import { workerClient } from "../../../src/remote/worker.ts";
import { runnerFor } from "../../../src/sessions/remote-runner.ts";
import type {
  SessionError,
  SessionRef,
  SessionStatus,
  StopOutcome,
} from "../../../src/sessions/runner.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

type Mod = typeof import("../../../src/sessions/done-cleanup.ts");

/** Loads the module inside the test, so a base without it fails by assertion. */
async function load(): Promise<Mod> {
  const mod = await import("../../../src/sessions/done-cleanup.ts").catch(() => null);
  expect(mod?.cleanDoneUnit).toBeDefined();
  expect(mod?.cleanDoneUnits).toBeDefined();
  if (mod === null) throw new Error("the done cleanup is missing");
  return mod;
}

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const unitOf = (sessionId: string) => `devd-session-${sessionId}`;
const detail = "no route";

/** A machine whose systemd user units live in a map; every call is recorded by unit name. */
class Machine extends StubRunner {
  readonly active = new Set<string>();
  readonly calls: { verb: "status" | "stop"; unit: string }[] = [];
  statusError: string | null = null;
  /** The state read never answers; it ends only when the caller aborts it. */
  statusHangs = false;
  /** Runs once the first state read has answered. */
  afterStatus: (() => void) | null = null;
  stopError: string | null = null;
  /** The unit stays active though the stop answers success. */
  stopLies = false;
  /** The unit ends by itself just before the stop reaches it, so the stop errors. */
  vanishBeforeStop = false;
  /** A hold on every stop: it answers only when the test opens the gate. */
  gate: (() => Promise<void>) | null = null;
  entered = 0;

  override async status(
    s: SessionRef,
    opts?: { readonly signal?: AbortSignal },
  ): Promise<Result<SessionStatus, SessionError>> {
    this.calls.push({ verb: "status", unit: s.handle });
    if (this.statusHangs)
      return new Promise((resolve) =>
        opts?.signal?.addEventListener("abort", () =>
          resolve(err({ kind: "status-failed", detail: "aborted" })),
        ),
      );
    if (this.statusError !== null) return err({ kind: "status-failed", detail: this.statusError });
    const answer = ok<SessionStatus>(this.active.has(s.handle) ? "running" : "stopped");
    const hook = this.afterStatus;
    this.afterStatus = null;
    hook?.();
    return answer;
  }

  override async stop(s: SessionRef): Promise<Result<StopOutcome, SessionError>> {
    this.calls.push({ verb: "stop", unit: s.handle });
    this.entered++;
    if (this.gate !== null) await this.gate();
    if (this.vanishBeforeStop) {
      this.active.delete(s.handle);
      return err({ kind: "stop-failed", detail: "unit not loaded" });
    }
    if (this.stopError !== null) return err({ kind: "stop-failed", detail: this.stopError });
    if (!this.stopLies) this.active.delete(s.handle);
    return ok("stopped");
  }

  stopUnits(): string[] {
    return this.calls.filter((c) => c.verb === "stop").map((c) => c.unit);
  }
}

/** The worker verbs of a machine, answered from its `Machine`: what `devd worker` would print. */
class WorkerHost implements Transport {
  down = false;
  /** Every call ends with the transport's own timeout, as an unanswered ssh does. */
  timesOut = false;
  readonly machine: Machine;
  constructor(machine: Machine) {
    this.machine = machine;
  }

  async exec(_alias: string, argv: readonly string[], opts: ExecOptions) {
    if (this.down) return err<TransportError>({ kind: "unreachable", detail: "no route to host" });
    if (this.timesOut) return err<TransportError>({ kind: "timeout", timeoutMs: opts.timeoutMs });
    const verb = argv[2];
    const body = z.object({ session_id: z.string() }).parse(JSON.parse(opts.stdin ?? "{}"));
    const ref: SessionRef = {
      sessionId: body.session_id,
      name: "eng:A-1",
      runtime: "claude",
      handle: unitOf(body.session_id),
    };
    const base = { session_id: body.session_id, name: "eng:A-1" };
    if (verb === "status") {
      const res = await this.machine.status(ref);
      return ran(
        0,
        JSON.stringify(
          res.ok
            ? { ...base, result: res.value, handle: ref.handle, cwd: "/w" }
            : { result: "failed", reason: res.error.detail },
        ),
      );
    }
    if (verb === "sweep") {
      const swept = await this.machine.sweep(ref);
      return ran(
        0,
        JSON.stringify(
          swept.ok
            ? { result: "swept", session_id: body.session_id, killed: swept.value }
            : { result: "failed", reason: swept.error.detail },
        ),
      );
    }
    const res = await this.machine.stop(ref);
    return ran(
      0,
      JSON.stringify(
        res.ok
          ? { ...base, result: res.value === "stopped" ? "stopped" : "already-gone" }
          : { result: "failed", reason: res.error.detail },
      ),
    );
  }
}

function setup(machine = "hq") {
  const clock = new FakeClock(1_000_000);
  const path = join(tempDir(), "devd.db");
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const local = new Machine();
  const host = new WorkerHost(local);
  const logger = new MemoryLogger(clock);
  const runnerForMachine = (alias: string) => runnerFor(alias, workerClient(host), local);
  const deps = {
    store,
    runner: local,
    runnerFor: runnerForMachine,
    clock,
    logger,
    hq: "hq",
  };
  /** A running Engineer row with its unit active on the machine. */
  const session = (n: number, over: Partial<NewSession> = {}) => {
    const sid = id(n);
    store.insertSession({
      session_id: sid,
      name: `eng:A-${n}`,
      role: "engineer",
      card_id: `A-${n}`,
      project: "p1",
      machine,
      runtime: "claude",
      handle: unitOf(sid),
      cwd: `/w/${n}`,
      status: "running",
      started_at: 5_000,
      ...over,
    });
    local.active.add(unitOf(sid));
    return sid;
  };
  const end = (sid: string, reason: ExitReason | null) => {
    store.recordSessionExit(sid, reason);
  };
  const events = (kind: string) => store.eventsOfKind(kind);
  const stopped = () => events("session.done-unit-stopped");
  const failed = () => events("session.done-unit-stop-failed");
  return { clock, path, store, machine: local, host, deps, session, end, stopped, failed, logger };
}

const MACHINES: string[] = ["hq", "m1"];

describe.each(MACHINES)("done cleanup on %s", (where) => {
  test("a done session's unit is stopped by its exact name, once", async () => {
    const mod = await load();
    const t = setup(where);
    const sid = t.session(1);
    t.end(sid, "done");
    const res = await mod.cleanDoneUnit(sid, t.deps);
    expect(res).toBe("cleaned");
    expect(t.machine.stopUnits()).toEqual([unitOf(sid)]);
    expect(t.machine.active.has(unitOf(sid))).toBe(false);
    expect((await t.machine.status(refOf(sid))).ok).toBe(true);
    expect(t.stopped()).toHaveLength(1);
    expect(t.stopped()[0]?.data).toMatchObject({ session: sid, machine: where });
  });

  test("two sessions sharing an id prefix: stopping one calls nothing for the other", async () => {
    const mod = await load();
    const t = setup(where);
    const short = id(1);
    const long = `${id(1)}-2`;
    t.session(1);
    t.store.insertSession({
      session_id: long,
      name: "eng:A-2",
      role: "engineer",
      card_id: "A-2",
      project: "p1",
      machine: where,
      runtime: "claude",
      handle: unitOf(long),
      cwd: "/w/2",
      status: "running",
      started_at: 5_000,
    });
    t.machine.active.add(unitOf(long));
    t.end(short, "done");
    await mod.cleanDoneUnit(short, t.deps);
    expect(t.machine.calls.every((c) => c.unit === unitOf(short))).toBe(true);
    expect(t.machine.active.has(unitOf(long))).toBe(true);
  });

  test("a redelivery after a proved stop makes no call and no event", async () => {
    const mod = await load();
    const t = setup(where);
    const sid = t.session(1);
    t.end(sid, "done");
    await mod.cleanDoneUnit(sid, t.deps);
    const calls = t.machine.calls.length;
    expect(await mod.cleanDoneUnit(sid, t.deps)).toBe("skipped");
    expect(t.machine.calls).toHaveLength(calls);
    expect(t.stopped()).toHaveLength(1);
  });

  test("concurrent deliveries make one stop and one event", async () => {
    const mod = await load();
    const t = setup(where);
    const sid = t.session(1);
    t.end(sid, "done");
    let release = () => {};
    t.machine.gate = () => new Promise<void>((r) => (release = r));
    const first = mod.cleanDoneUnit(sid, t.deps);
    const second = mod.cleanDoneUnit(sid, t.deps);
    try {
      // The stop has entered the machine after a bounded number of turns, or the test fails.
      for (let turns = 0; t.machine.entered === 0 && turns < 1_000; turns++)
        await Promise.resolve();
      expect(t.machine.entered).toBe(1);
    } finally {
      release();
      await Promise.all([first, second]);
    }
    expect(t.machine.stopUnits()).toHaveLength(1);
    expect(t.stopped()).toHaveLength(1);
  });

  test("two connections to one database, delivering at once, stop the unit once", async () => {
    const mod = await load();
    const t = setup(where);
    const sid = t.session(1);
    t.end(sid, "done");
    const other = Store.open(t.path, t.clock);
    if (!other.ok) throw new Error(other.error.kind);
    const lockDir = tempDir();
    let release = () => {};
    t.machine.gate = () => new Promise<void>((r) => (release = r));
    const first = mod.cleanDoneUnit(sid, { ...t.deps, lockDir });
    const second = mod.cleanDoneUnit(sid, { ...t.deps, store: other.value, lockDir });
    try {
      for (let turns = 0; t.machine.entered === 0 && turns < 1_000; turns++)
        await Promise.resolve();
      expect(t.machine.entered).toBe(1);
    } finally {
      release();
      await Promise.all([first, second]);
    }
    expect(t.machine.stopUnits()).toHaveLength(1);
    expect(t.stopped()).toHaveLength(1);
    other.value.close();
  });

  test("an exit for another reason is cleaned up like a done one", async () => {
    const mod = await load();
    const t = setup(where);
    const crash = t.session(1);
    const stop = t.session(2);
    t.end(crash, null);
    t.end(stop, "stop");
    expect(await mod.cleanDoneUnit(crash, t.deps)).toBe("cleaned");
    expect(await mod.cleanDoneUnit(stop, t.deps)).toBe("cleaned");
    expect(t.machine.stopUnits()).toEqual([unitOf(crash), unitOf(stop)]);
    expect(t.stopped()).toHaveLength(2);
  });

  test("a gone-check stops a persisted gone session once, and not again", async () => {
    const mod = await load();
    const { markGone } = await import("../../../src/sessions/gone-check.ts");
    const t = setup(where);
    const sid = t.session(1);
    t.end(sid, "done");
    const run = () => markGone([], t.deps, "test:gone-check");
    await run();
    expect(t.machine.stopUnits()).toEqual([unitOf(sid)]);
    expect(t.stopped()).toHaveLength(1);
    expect(t.stopped()[0]?.data).toMatchObject({ session: sid, machine: where });
    const calls = t.machine.calls.length;
    await run();
    expect(t.machine.calls).toHaveLength(calls);
    expect(t.stopped()).toHaveLength(1);
    expect(mod.UNIT_STOPPED).toBe("session.done-unit-stopped");
  });

  test("a gone session whose unit is inactive causes no stop and no event", async () => {
    const mod = await load();
    const t = setup(where);
    const sid = t.session(1);
    t.machine.active.delete(unitOf(sid));
    t.end(sid, "done");
    expect(await mod.cleanDoneUnit(sid, t.deps)).toBe("left");
    expect(t.machine.stopUnits()).toEqual([]);
    expect(t.stopped()).toHaveLength(0);
    expect(t.failed()).toHaveLength(0);
  });

  test("a failed stop leaves one event; the next gone-check stops the unit", async () => {
    const { markGone } = await import("../../../src/sessions/gone-check.ts");
    const t = setup(where);
    const sid = t.session(1);
    t.end(sid, "done");
    t.machine.stopError = detail;
    if (where !== "hq") t.host.down = true;
    await markGone([], t.deps, "test:gone-check");
    expect(t.store.getSession(sid)?.status).toBe("gone");
    expect(t.failed()).toHaveLength(1);
    expect(t.failed()[0]?.data.reason).toContain(where === "hq" ? detail : "no route");
    // The same failure on the next check adds no second event.
    await markGone([], t.deps, "test:gone-check");
    expect(t.failed()).toHaveLength(1);
    t.machine.stopError = null;
    t.host.down = false;
    await markGone([], t.deps, "test:gone-check");
    expect(t.machine.active.has(unitOf(sid))).toBe(false);
    expect(t.stopped()).toHaveLength(1);
    expect(t.failed()).toHaveLength(1);
  });

  test("a redelivery after a failed stop tries again and succeeds", async () => {
    const mod = await load();
    const t = setup(where);
    const sid = t.session(1);
    t.end(sid, "done");
    t.machine.stopError = detail;
    expect(await mod.cleanDoneUnit(sid, t.deps)).toBe("failed");
    t.machine.stopError = null;
    expect(await mod.cleanDoneUnit(sid, t.deps)).toBe("cleaned");
    expect(t.machine.stopUnits()).toHaveLength(2);
    expect(t.failed()).toHaveLength(1);
    expect(t.stopped()).toHaveLength(1);
  });

  test("a state read that errors writes one event and a later check retries", async () => {
    const mod = await load();
    const t = setup(where);
    const sid = t.session(1);
    t.end(sid, "done");
    t.machine.statusError = detail;
    expect(await mod.cleanDoneUnit(sid, t.deps)).toBe("failed");
    expect(t.store.getSession(sid)?.status).toBe("gone");
    expect(t.failed()).toHaveLength(1);
    expect(t.machine.stopUnits()).toEqual([]);
    t.machine.statusError = null;
    expect(await mod.cleanDoneUnit(sid, t.deps)).toBe("cleaned");
    expect(t.machine.stopUnits()).toEqual([unitOf(sid)]);
  });

  test("a state read that times out writes one event; a later gone-check retries", async () => {
    const mod = await load();
    const { markGone } = await import("../../../src/sessions/gone-check.ts");
    const t = setup(where);
    const sid = t.session(1);
    t.end(sid, "done");
    let first: Promise<string>;
    if (where === "hq") {
      // The read never answers until the cleanup aborts it at the end of its budget.
      t.machine.statusHangs = true;
      first = mod.cleanDoneUnit(sid, t.deps);
      for (let turns = 0; t.machine.calls.length === 0 && turns < 1_000; turns++)
        await Promise.resolve();
      expect(t.machine.calls).toHaveLength(1);
      t.clock.advance(31_000);
    } else {
      // The transport ends the call at its own timeout.
      t.host.timesOut = true;
      first = mod.cleanDoneUnit(sid, t.deps);
    }
    expect(await first).toBe("failed");
    expect(t.store.getSession(sid)?.status).toBe("gone");
    expect(t.failed()).toHaveLength(1);
    expect(String(t.failed()[0]?.data.reason).length).toBeGreaterThan(0);
    expect(t.machine.stopUnits()).toEqual([]);
    t.machine.statusHangs = false;
    t.host.timesOut = false;
    await markGone([], t.deps, "test:gone-check");
    expect(t.machine.stopUnits()).toEqual([unitOf(sid)]);
    expect(t.stopped()).toHaveLength(1);
  });

  test("a session resumed after the state read is not stopped", async () => {
    const mod = await load();
    const t = setup(where);
    const sid = t.session(1);
    t.end(sid, "done");
    // The resume lands between the read and the stop.
    t.machine.afterStatus = () => {
      t.clock.advance(1_000);
      t.store.markSessionResumed(sid);
    };
    expect(await mod.cleanDoneUnit(sid, t.deps)).toBe("skipped");
    expect(t.machine.stopUnits()).toEqual([]);
    expect(t.machine.active.has(unitOf(sid))).toBe(true);
    expect(t.stopped()).toHaveLength(0);
    expect(t.failed()).toHaveLength(0);
  });

  test("a stop that answers success while the unit stays active is a failure, retried", async () => {
    const mod = await load();
    const t = setup(where);
    const sid = t.session(1);
    t.end(sid, "done");
    t.machine.stopLies = true;
    expect(await mod.cleanDoneUnit(sid, t.deps)).toBe("failed");
    expect(t.failed()).toHaveLength(1);
    expect(t.stopped()).toHaveLength(0);
    t.machine.stopLies = false;
    expect(await mod.cleanDoneUnit(sid, t.deps)).toBe("cleaned");
  });

  test("a unit that vanishes between the read and the stop is cleaned up with no event", async () => {
    const mod = await load();
    const t = setup(where);
    const sid = t.session(1);
    t.end(sid, "done");
    t.machine.vanishBeforeStop = true;
    expect(await mod.cleanDoneUnit(sid, t.deps)).toBe("left");
    expect(t.failed()).toHaveLength(0);
    expect(t.stopped()).toHaveLength(0);
  });
});

function refOf(sid: string): SessionRef {
  return { sessionId: sid, name: "x", runtime: "claude", handle: unitOf(sid) };
}

describe("durable cleanup progress", () => {
  test("a stopped machine stays pending, then an empty cleanup is remembered across store opens", async () => {
    const mod = await load();
    const t = setup("m1");
    const sid = t.session(91);
    t.end(sid, "done");
    t.machine.active.delete(unitOf(sid));
    t.store.setMachinePower({
      machine: "m1",
      state: "stopped",
      changed_at: 10,
      idle_polls: 0,
      idle_since: null,
    });
    expect(await mod.cleanDoneUnit(sid, t.deps)).toBe("skipped");
    expect(t.store.eventsOfKind("session.done-unit-checked")).toHaveLength(0);
    t.store.setMachinePower({
      machine: "m1",
      state: "running",
      changed_at: 20,
      idle_polls: 0,
      idle_since: null,
    });
    expect(await mod.cleanDoneUnit(sid, t.deps)).toBe("left");
    expect(t.store.eventsOfKind("session.done-unit-checked")).toHaveLength(1);
    const reopened = Store.open(t.path, t.clock);
    if (!reopened.ok) throw new Error(reopened.error.kind);
    expect(await mod.cleanDoneUnit(sid, { ...t.deps, store: reopened.value })).toBe("skipped");
    reopened.value.close();
    // The resume can share a millisecond with the preceding cleanup event.
    expect(t.store.markSessionResumed(sid)).toBe(true);
    t.end(sid, "done");
    expect(await mod.cleanDoneUnit(sid, t.deps)).toBe("left");
    expect(t.store.eventsOfKind("session.done-unit-checked")).toHaveLength(2);
  });

  test("concurrent database connections respect the same retry limit", async () => {
    const mod = await load();
    const t = setup("m1");
    const sid = t.session(93);
    t.end(sid, "done");
    t.host.down = true;
    const lockDir = tempDir();
    const deps = { ...t.deps, lockDir };
    await mod.cleanDoneUnit(sid, deps);
    await mod.cleanDoneUnit(sid, deps);
    const other = Store.open(t.path, t.clock);
    if (!other.ok) throw new Error(other.error.kind);
    await Promise.all([
      mod.cleanDoneUnit(sid, deps),
      mod.cleanDoneUnit(sid, { ...deps, store: other.value }),
    ]);
    expect(t.store.eventsOfKind("session.done-unit-retry")).toHaveLength(3);
    other.value.close();
  });

  test("retries stop after three failures and restart when machine power changes", async () => {
    const mod = await load();
    const t = setup("m1");
    const sid = t.session(92);
    t.end(sid, "done");
    t.store.setMachinePower({
      machine: "m1",
      state: "running",
      changed_at: 10,
      idle_polls: 0,
      idle_since: null,
    });
    t.host.down = true;
    for (let i = 0; i < 3; i++) expect(await mod.cleanDoneUnit(sid, t.deps)).toBe("failed");
    expect(await mod.cleanDoneUnit(sid, t.deps)).toBe("skipped");
    expect(t.store.eventsOfKind("session.done-unit-retry")).toHaveLength(3);
    t.host.down = false;
    t.store.setMachinePower({
      machine: "m1",
      state: "running",
      changed_at: 20,
      idle_polls: 0,
      idle_since: null,
    });
    expect(await mod.cleanDoneUnit(sid, t.deps)).toBe("cleaned");
  });
});
