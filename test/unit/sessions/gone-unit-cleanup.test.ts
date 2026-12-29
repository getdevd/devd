import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import { type ExitReason, PENDING_ROW_RUNTIME, Store } from "../../../src/core/store.ts";
import { cleanDoneUnits } from "../../../src/sessions/done-cleanup.ts";
import type {
  SessionError,
  SessionRef,
  SessionStatus,
  StopOutcome,
} from "../../../src/sessions/runner.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const id = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`;

/** A machine whose active units are session ids; each stop is recorded. */
class Machine extends StubRunner {
  readonly active = new Set<string>();
  afterStatus: (() => void) | null = null;

  override async status(s: SessionRef): Promise<Result<SessionStatus, SessionError>> {
    const answer = ok<SessionStatus>(this.active.has(s.sessionId) ? "running" : "stopped");
    const hook = this.afterStatus;
    this.afterStatus = null;
    hook?.();
    return answer;
  }

  override async stop(s: SessionRef): Promise<Result<StopOutcome, SessionError>> {
    this.stops.push(s.sessionId);
    this.active.delete(s.sessionId);
    return ok("stopped");
  }
}

function setup() {
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const hq = new Machine();
  const worker = new Machine();
  const deps = {
    store,
    runner: hq,
    runnerFor: () => worker,
    clock,
    logger: new MemoryLogger(clock),
    hq: "hq",
  };
  /** A gone row with an active unit; `machine` picks which runner holds the unit. */
  const gone = (
    n: number,
    reason: ExitReason | null,
    over: { machine?: string; runtime?: string; handle?: string; startedAt?: number } = {},
  ) => {
    const sid = id(n);
    const machine = over.machine ?? "hq";
    store.insertSession({
      session_id: sid,
      name: `eng:A-${n}`,
      role: "engineer",
      card_id: `A-${n}`,
      project: "p1",
      machine,
      runtime: over.runtime ?? "claude",
      handle: over.handle ?? `devd-session-${sid}`,
      cwd: `/w/${n}`,
      status: "running",
      started_at: over.startedAt ?? 5_000,
    });
    (machine === "hq" ? hq : worker).active.add(sid);
    store.recordSessionExit(sid, reason);
    return sid;
  };
  const stopped = () => store.eventsOfKind("session.done-unit-stopped");
  return { clock, store, hq, worker, deps, gone, stopped };
}

describe("gone-row cleanup stops the unit whatever the exit reason", () => {
  const reasons: (ExitReason | null)[] = [null, "blocked", "idle", "wall-time", "stop", "done"];

  test("each reason and a pending row are stopped once, with one proof event each", async () => {
    const t = setup();
    const sids = reasons.map((reason, i) => t.gone(i + 1, reason));
    sids.push(t.gone(20, null, { runtime: PENDING_ROW_RUNTIME, handle: "pending" }));
    await cleanDoneUnits(t.deps);
    expect([...t.hq.stops].sort()).toEqual([...sids].sort());
    expect(t.stopped()).toHaveLength(sids.length);
    for (const sid of sids) expect(t.hq.active.has(sid)).toBe(false);
  });

  test("a young gone pending row, a launch in flight, is not stopped", async () => {
    const t = setup();
    const sid = t.gone(1, null, {
      runtime: PENDING_ROW_RUNTIME,
      handle: "pending",
      startedAt: t.clock.now() - 60_000,
    });
    await cleanDoneUnits(t.deps);
    expect(t.hq.stops).toEqual([]);
    expect(t.hq.active.has(sid)).toBe(true);
    expect(t.stopped()).toHaveLength(0);
  });

  test("a second pass makes no stop call", async () => {
    const t = setup();
    t.gone(1, null);
    t.gone(2, "blocked");
    await cleanDoneUnits(t.deps);
    const stops = t.hq.stops.length;
    await cleanDoneUnits(t.deps);
    expect(stops).toBe(2);
    expect(t.hq.stops).toHaveLength(stops);
    expect(t.stopped()).toHaveLength(2);
  });

  test("a row on a worker is stopped through the worker's runner", async () => {
    const t = setup();
    t.store.setMachinePower({
      machine: "m1",
      state: "running",
      changed_at: 1,
      idle_polls: 0,
      idle_since: null,
    });
    const sid = t.gone(1, "idle", { machine: "m1" });
    await cleanDoneUnits(t.deps);
    expect(t.worker.stops).toEqual([sid]);
    expect(t.hq.stops).toEqual([]);
    expect(t.stopped()).toHaveLength(1);
  });

  test("a row resumed after the first read is not stopped", async () => {
    const t = setup();
    const sid = t.gone(1, null);
    t.hq.afterStatus = () => {
      t.clock.advance(1_000);
      t.store.markSessionResumed(sid);
    };
    await cleanDoneUnits(t.deps);
    expect(t.hq.stops).toEqual([]);
    expect(t.hq.active.has(sid)).toBe(true);
    expect(t.stopped()).toHaveLength(0);
  });

  test("a row on a machine recorded stopped is skipped", async () => {
    const t = setup();
    t.store.setMachinePower({
      machine: "m1",
      state: "stopped",
      changed_at: 1,
      idle_polls: 0,
      idle_since: null,
    });
    t.gone(1, null, { machine: "m1" });
    await cleanDoneUnits(t.deps);
    expect(t.worker.stops).toEqual([]);
    expect(t.stopped()).toHaveLength(0);
  });
});
