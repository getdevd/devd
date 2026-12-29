import { describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { type ExitReason, type NewSession, Store } from "../../../src/core/store.ts";
import {
  type LifecycleDeps,
  recoverSessionsLocked,
  refreshSessions,
  stopSession,
} from "../../../src/sessions/lifecycle.ts";
import type { SessionError, SessionRunner } from "../../../src/sessions/runner.ts";
import { sessionsLock } from "../../../src/sessions/spawn.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;
const NOW = 100 * HOUR;
const SID = "00000000-0000-4000-8000-0000000000a1";
const SID2 = "00000000-0000-4000-8000-0000000000a2";
const SID3 = "00000000-0000-4000-8000-0000000000a3";

const failure = (): Result<never, SessionError> =>
  err({ kind: "status-failed", detail: "no route" });

/** Lets queued work (the detached call, its store and file reads) run for a while. */
async function nap(): Promise<void> {
  for (let i = 0; i < 40; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

const unexpected = async (): Promise<never> => {
  throw new Error("not scripted");
};

type Script = {
  status: (id: string, signal?: AbortSignal) => ReturnType<SessionRunner["status"]>;
  stop: (id: string) => ReturnType<SessionRunner["stop"]>;
};

/** A remote runner whose status and stop come from the test, and that counts its calls. */
class Scripted implements SessionRunner {
  readonly calls: string[] = [];
  script: Script = {
    status: async () => ok("running"),
    stop: async () => ok("stopped"),
  };
  start = unexpected;
  usage: SessionRunner["usage"] = async () => ok(null);
  buckets: SessionRunner["buckets"] = async () => ok(null);
  idle = unexpected;
  pane = unexpected;
  sendKeys = unexpected;
  activity = unexpected;
  machineSessions = unexpected;
  outsideWork = unexpected;
  detach = unexpected;
  once = unexpected;
  status: SessionRunner["status"] = async (ref, opts) => {
    this.calls.push(`status ${ref.sessionId}`);
    return this.script.status(ref.sessionId, opts?.signal);
  };
  stop: SessionRunner["stop"] = async (ref) => {
    this.calls.push(`stop ${ref.sessionId}`);
    return this.script.stop(ref.sessionId);
  };
  resume: SessionRunner["resume"] = async (ref) => {
    this.calls.push(`resume ${ref.sessionId}`);
    return ok(undefined);
  };
}

function setup() {
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const runner = new Scripted();
  const hqRunner = new Scripted();
  const deps: LifecycleDeps = {
    store,
    runner: hqRunner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 }, w1: { slots: 4, ssh: { host: "h", user: "u", key: "/k" } } },
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
  };
  store.setMachinePower({ machine: "w1", state: "running", changed_at: 1, idle_polls: 0 });
  /** A gone Engineer of A-1 on w1 with the given exit reason. */
  const add = (id: string, reason: ExitReason | null, over: Partial<NewSession> = {}): void => {
    insertOpen(store, {
      session_id: id,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p1",
      machine: "w1",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "running",
      started_at: NOW - 10 * HOUR,
      ...over,
    });
    store.recordSessionExit(id, reason);
  };
  /** An outcome event placed `ageMs` ago. */
  const outcome = (kind: "card.done" | "card.blocked", session: string, ageMs: number) => {
    clock.advance(-ageMs);
    store.appendEvent(kind, { card: "A-1", session });
    clock.advance(ageMs);
  };
  const events = (kind: string) => store.eventsOfKind(kind);
  const pending = () => store.pendingMessages(["eng:A-1"]);
  return { clock, store, runner, hqRunner, deps, add, outcome, events, pending };
}

type T = ReturnType<typeof setup>;
const refresh = async (t: T) => {
  const res = await refreshSessions(t.deps);
  if (!res.ok) throw new Error(res.error.kind);
  const lock = await sessionsLock(t.deps);
  if (!lock.ok) throw new Error(lock.error);
  try {
    const warnings = await recoverSessionsLocked(
      t.deps,
      {},
      null,
      () => true,
      new Set(res.value.unchecked ?? []),
    );
    return [...res.value.warnings, ...warnings];
  } finally {
    lock.value.release();
  }
};

describe("reconcileGone: a done session that still runs on its worker", () => {
  test("is stopped once, then a later refresh only asks status", async () => {
    const t = setup();
    t.add(SID, "done");
    t.outcome("card.done", SID, HOUR);
    const warnings = await refresh(t);
    expect(t.runner.calls.filter((c) => c.startsWith("stop"))).toEqual([`stop ${SID}`]);
    expect(t.events("session.orphan-stopped").map((e) => e.data)).toEqual([
      { session: SID, machine: "w1", card: "A-1" },
    ]);
    expect(
      warnings.filter((w) => w.includes("was recorded gone but still ran on w1; stopped it")),
    ).toHaveLength(1);

    t.runner.calls.length = 0;
    t.runner.script.status = async () => ok("stopped");
    await refresh(t);
    expect(t.runner.calls).toEqual([`status ${SID}`]);
    expect(t.events("session.orphan-stopped")).toHaveLength(1);
  });

  test("a blocked row with no newer Engineer is flagged once and never stopped", async () => {
    const t = setup();
    t.add(SID, "blocked");
    t.outcome("card.blocked", SID, HOUR);
    const first = await refresh(t);
    expect(t.runner.calls.some((c) => c.startsWith("stop"))).toBe(false);
    expect(t.events("session.gone-but-running")).toHaveLength(1);
    expect(first.some((w) => w.includes("not stopped") && w.includes(`devd stop ${SID}`))).toBe(
      true,
    );
    await refresh(t);
    expect(t.events("session.gone-but-running")).toHaveLength(1);
  });

  test("a gone row that still runs warns once; a new gone state after a resume warns again", async () => {
    const t = setup();
    t.add(SID, "blocked");
    t.outcome("card.blocked", SID, HOUR);
    const flagged = (ws: string[]) => ws.filter((w) => w.includes("not stopped")).length;
    expect(flagged(await refresh(t))).toBe(1);
    expect(flagged(await refresh(t))).toBe(0);
    expect(flagged(await refresh(t))).toBe(0);
    // The session runs again and is gone again, at the same clock time as the first
    // warning: a new gone state.
    t.store.markSessionResumed(SID);
    t.store.recordSessionExit(SID, "blocked");
    t.outcome("card.blocked", SID, 0);
    expect(flagged(await refresh(t))).toBe(1);
    expect(flagged(await refresh(t))).toBe(0);
    // A second resume at the same clock time is a third gone state too.
    t.store.markSessionResumed(SID);
    t.store.recordSessionExit(SID, "blocked");
    t.outcome("card.blocked", SID, 0);
    expect(flagged(await refresh(t))).toBe(1);
    expect(flagged(await refresh(t))).toBe(0);
    expect(t.events("session.gone-but-running")).toHaveLength(3);
  });

  test("no outcome event gives no check at all", async () => {
    const t = setup();
    t.add(SID, "done");
    await refresh(t);
    expect(t.runner.calls).toEqual([]);
  });

  test.each([
    [
      "an older done followed by a blocked",
      (t: T) => {
        t.outcome("card.done", SID, 3 * HOUR);
        t.outcome("card.blocked", SID, HOUR);
      },
    ],
  ])("%s is flagged and not stopped", async (_n, seed) => {
    const t = setup();
    // A row that is stopped, not ended: its card has not ended.
    t.add(SID, "stop");
    seed(t);
    await refresh(t);
    expect(t.runner.calls.some((c) => c.startsWith("stop"))).toBe(false);
    expect(t.events("session.gone-but-running")).toHaveLength(1);
  });

  test("a done before or at the resume belongs to the earlier attempt", async () => {
    for (const age of [HOUR, 0]) {
      const t = setup();
      t.add(SID, "done");
      t.outcome("card.done", SID, age);
      t.store.markSessionResumed(SID);
      // The new attempt stopped: its row is stopped, not ended.
      t.store.recordSessionExit(SID, "stop");
      expect(t.store.getSession(SID)?.resumed_at).toBe(NOW);
      await refresh(t);
      expect(t.runner.calls.some((c) => c.startsWith("stop"))).toBe(false);
      expect(t.events("session.gone-but-running")).toHaveLength(1);
    }
  });

  test("an ended row is stopped; a stopped row of a card that has not ended is not; a resumed attempt that stopped is not", async () => {
    const at = setup();
    at.add(SID, "done", { started_at: NOW - HOUR });
    at.outcome("card.done", SID, HOUR - 1);
    await refresh(at);
    expect(at.runner.calls).toContain(`stop ${SID}`);

    const before = setup();
    before.add(SID, "stop", { started_at: NOW - HOUR });
    before.outcome("card.done", SID, HOUR + 1);
    await refresh(before);
    expect(before.runner.calls.some((c) => c.startsWith("stop"))).toBe(false);
    expect(before.events("session.gone-but-running")).toHaveLength(1);

    const resumed = setup();
    resumed.add(SID, "done");
    resumed.clock.advance(-HOUR);
    resumed.store.markSessionResumed(SID);
    resumed.clock.advance(HOUR - 1000);
    resumed.outcome("card.done", SID, 0);
    resumed.clock.advance(1000);
    resumed.store.recordSessionExit(SID, "stop");
    await refresh(resumed);
    expect(resumed.runner.calls.some((c) => c.startsWith("stop"))).toBe(false);
  });
});

describe("reconcileGone: which rows are checked", () => {
  test("a row with a newer Engineer row is stopped, whatever its exit reason", async () => {
    const t = setup();
    t.add(SID, "done");
    t.add(SID2, null, { started_at: NOW - HOUR });
    t.outcome("card.done", SID, 2 * HOUR);
    await refresh(t);
    expect(t.runner.calls.filter((c) => c.startsWith("stop"))).toContain(`stop ${SID}`);
  });

  test("an HQ verifier row with a newer row is stopped through the local runner", async () => {
    const t = setup();
    t.add(SID, null, { machine: "hq", started_at: NOW - 30 * 60_000 });
    t.add(SID2, null, { machine: "hq", started_at: NOW - 28 * 60_000 });
    t.outcome("card.blocked", "00000000-0000-4000-8000-0000000000a9", 27 * 60_000);
    t.hqRunner.script.status = async (id) => ok(id === SID ? "running" : "stopped");
    const warnings = await refresh(t);
    expect(t.hqRunner.calls.filter((c) => c.startsWith("stop"))).toEqual([`stop ${SID}`]);
    expect(t.events("session.orphan-stopped").map((e) => e.data.session)).toEqual([SID]);
    expect(warnings.some((w) => w.includes("was recorded gone but still ran; stopped it"))).toBe(
      true,
    );
  });

  test("a worker row with reason wall-time is stopped once its card has ended", async () => {
    const t = setup();
    t.add(SID, "wall-time", { started_at: NOW - 30 * 60_000 });
    t.outcome("card.done", "00000000-0000-4000-8000-0000000000a9", 20 * 60_000);
    t.store.endCard("A-1", "done");
    await refresh(t);
    expect(t.runner.calls.filter((c) => c.startsWith("stop"))).toEqual([`stop ${SID}`]);
  });

  test("a wall-time row with only a blocked outcome is flagged once", async () => {
    const t = setup();
    t.add(SID, "wall-time");
    t.outcome("card.blocked", SID, HOUR);
    await refresh(t);
    await refresh(t);
    expect(t.runner.calls.some((c) => c.startsWith("stop"))).toBe(false);
    expect(t.events("session.gone-but-running")).toHaveLength(1);
  });

  test("a row resumed after the card.done is flagged, not stopped", async () => {
    const t = setup();
    t.add(SID, "wall-time", { started_at: NOW - 5 * HOUR });
    t.outcome("card.done", SID, 20 * 60_000);
    t.clock.advance(10 * 60_000);
    t.store.markSessionResumed(SID);
    t.store.recordSessionExit(SID, "wall-time");
    await refresh(t);
    expect(t.runner.calls.some((c) => c.startsWith("stop"))).toBe(false);
    expect(t.events("session.gone-but-running")).toHaveLength(1);
  });

  test("an HQ row that does not run is marked checked", async () => {
    const t = setup();
    t.add(SID, null, { machine: "hq" });
    t.outcome("card.done", SID, 5 * 60_000);
    t.hqRunner.script.status = async () => ok("stopped");
    await refresh(t);
    expect(t.events("session.gone-checked").map((e) => e.data.session)).toEqual([SID]);
    expect(t.hqRunner.calls.some((c) => c.startsWith("stop"))).toBe(false);
  });

  test("a stopped or stopping machine, hq, a TL, an old outcome and reason stop get no call", async () => {
    for (const state of ["stopped", "stopping"] satisfies ("stopped" | "stopping")[]) {
      const t = setup();
      t.store.setMachinePower({ machine: "w1", state, changed_at: 1, idle_polls: 0 });
      t.add(SID, "done");
      t.outcome("card.done", SID, HOUR);
      await refresh(t);
      expect(t.runner.calls).toEqual([]);
    }
    const t = setup();
    t.add(SID2, "done", { role: "tl", card_id: null, name: "tl:p1" });
    t.outcome("card.done", SID, HOUR);
    await refresh(t);
    expect(t.runner.calls.filter((c) => !c.startsWith("resume"))).toEqual([]);

    const old = setup();
    old.add(SID, "done");
    old.outcome("card.done", SID, 25 * HOUR);
    await refresh(old);
    expect(old.runner.calls).toEqual([]);
  });

  test("a stopped machine does not read old card history, but is checked after starting", async () => {
    const t = setup();
    t.add(SID, "done");
    t.outcome("card.done", SID, HOUR);
    t.store.setMachinePower({ machine: "w1", state: "stopped", changed_at: 1, idle_polls: 0 });
    const reads = spyOn(t.store, "eventWhere");
    await refreshSessions(t.deps, {}, { skipFinalUsage: true });
    expect(reads).not.toHaveBeenCalled();
    t.store.setMachinePower({ machine: "w1", state: "running", changed_at: 2, idle_polls: 0 });
    await refreshSessions(t.deps, {}, { skipFinalUsage: true });
    expect(reads).toHaveBeenCalled();
    expect(t.runner.calls).toContain(`status ${SID}`);
    reads.mockRestore();
  });

  test("a status error is one warning, no event and no stop; a failed stop is one warning", async () => {
    const t = setup();
    t.add(SID, "done");
    t.outcome("card.done", SID, HOUR);
    t.runner.script.status = async () => failure();
    const warnings = await refresh(t);
    expect(warnings.filter((w) => w.includes("eng:A-1"))).toHaveLength(1);
    expect(t.runner.calls.some((c) => c.startsWith("stop"))).toBe(false);
    expect(t.events("session.orphan-stopped")).toEqual([]);

    t.runner.script.status = async () => ok("running");
    t.runner.script.stop = async () => failure();
    const second = await refresh(t);
    expect(second.filter((w) => w.includes("eng:A-1"))).toHaveLength(1);
    expect(t.events("session.orphan-stopped")).toEqual([]);
  });
});

describe("reconcileGone: recovery suppression", () => {
  test("a pending message does not resume a row found running; a later refresh resumes it", async () => {
    const t = setup();
    t.add(SID, "done");
    t.outcome("card.blocked", SID, HOUR);
    t.store.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: "eng:A-1",
      text: "more work",
    });
    await refresh(t);
    expect(t.runner.calls.some((c) => c.startsWith("resume"))).toBe(false);
    expect(t.pending()).toHaveLength(1);

    t.runner.script.status = async () => ok("stopped");
    await refresh(t);
    expect(t.runner.calls.some((c) => c.startsWith("resume"))).toBe(true);
  });

  test("a status error, a failed stop and a flagged blocked row are not resumed either", async () => {
    type Case = { reason: ExitReason; kind: "card.done" | "card.blocked"; tweak: (t: T) => void };
    const cases: Case[] = [
      {
        reason: "done",
        kind: "card.done",
        tweak: (t) => {
          t.runner.script.status = async () => failure();
        },
      },
      {
        reason: "done",
        kind: "card.done",
        tweak: (t) => {
          t.runner.script.stop = async () => failure();
        },
      },
      { reason: "blocked", kind: "card.blocked", tweak: () => {} },
    ];
    for (const { reason, kind, tweak } of cases) {
      const t = setup();
      t.add(SID, reason);
      t.outcome(kind, SID, HOUR);
      tweak(t);
      t.store.addMessage({
        kind: "owner-line",
        type: "message",
        from: "owner",
        to: "eng:A-1",
        text: "more work",
      });
      await refresh(t);
      expect(t.runner.calls.some((c) => c.startsWith("resume"))).toBe(false);
      expect(t.pending()).toHaveLength(1);
    }
  });

  test("the flag names the older attempt's own session id", async () => {
    const t = setup();
    t.add(SID, "blocked");
    insertOpen(t.store, {
      session_id: SID2,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p1",
      machine: "w1",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "running",
      started_at: NOW - 11 * HOUR,
    });
    t.outcome("card.blocked", SID, 2 * HOUR);
    const warnings = await refresh(t);
    expect(warnings.some((w) => w.includes(`devd stop ${SID}`) && !w.includes(SID2))).toBe(true);

    // The command the warning names stops that unit and not the newer session.
    t.runner.calls.length = 0;
    const stopped = await stopSession(SID, t.deps);
    expect(stopped.ok).toBe(true);
    expect(t.runner.calls).toEqual([`status ${SID}`, `stop ${SID}`]);
    expect(t.store.getSession(SID2)?.status).toBe("running");
    t.runner.script.status = async () => ok("stopped");
    const again = await stopSession(SID, t.deps);
    expect(!again.ok && again.error.kind).toBe("refused");
  });
});

describe("reconcileGone: the budget", () => {
  test("a status that never answers does not hold the lock; every candidate warns", async () => {
    const t = setup();
    for (const id of [SID, SID2, SID3]) {
      t.add(id, "done", { name: `eng:A-${id.slice(-1)}`, card_id: `A-${id.slice(-1)}` });
      t.store.appendEvent("card.done", { card: `A-${id.slice(-1)}`, session: id });
    }
    t.runner.script.status = (_id, signal) =>
      new Promise((resolve) => {
        signal?.addEventListener("abort", () => resolve(ok("running")));
      });
    const pending = refreshSessions(t.deps);
    // The status calls wait on the fake clock; move it past the 10 s budget.
    for (let i = 0; i < 12; i++) {
      await nap();
      t.clock.advance(1000);
    }
    const res = await pending;
    if (!res.ok) throw new Error(res.error.kind);
    expect(res.value.warnings.filter((w) => w.includes("w1"))).toHaveLength(3);
    expect(t.events("session.orphan-stopped")).toEqual([]);
    expect(t.runner.calls.some((c) => c.startsWith("stop"))).toBe(false);
    const lock = await sessionsLock(t.deps);
    expect(lock.ok).toBe(true);
    if (lock.ok) lock.value.release();
  });

  test("a stop that never resolves still returns within the budget", async () => {
    const t = setup();
    t.add(SID, "done");
    t.outcome("card.done", SID, HOUR);
    t.runner.script.stop = () => new Promise(() => {});
    const pending = refreshSessions(t.deps);
    for (let i = 0; i < 12; i++) {
      await nap();
      t.clock.advance(1000);
    }
    const res = await pending;
    if (!res.ok) throw new Error(res.error.kind);
    expect(res.value.warnings.some((w) => w.includes("did not answer in time"))).toBe(true);
    expect(t.events("session.orphan-stopped")).toEqual([]);
    const lock = await sessionsLock(t.deps);
    expect(lock.ok).toBe(true);
    if (lock.ok) lock.value.release();
  });
});

describe("recovery of a gone session whose card is Done", () => {
  const LIMIT = 3;
  /** A local gone row with a pending message; `cwd` is a real directory unless `missing`. */
  function gone(
    role: "engineer" | "em" | "tl",
    done: boolean,
    over: { resumes?: number; missing?: boolean } = {},
  ) {
    const t = setup();
    const name = role === "engineer" ? "eng:A-1" : `${role}:p1`;
    const card = role === "tl" ? null : "A-1";
    insertOpen(t.store, {
      session_id: SID,
      name,
      role,
      card_id: card,
      project: "p1",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: over.missing ? join(tempDir(), "absent") : tempDir(),
      status: "running",
      started_at: NOW - HOUR,
    });
    t.store.recordSessionExit(SID, null);
    for (let i = 0; i < (over.resumes ?? 0); i++) t.store.recordAutoResume(SID, "message");
    if (done) {
      t.store.appendEvent("card.done", { card: "A-1", session: SID });
      // A Done card is Done in the tracker too; an open card with an old record is reopened.
      t.store.upsertTrackerCard({
        connection: "c",
        linear_id: LinearId.parse("A-1"),
        title: "t",
        state_id: "s",
        state_name: "Done",
        url: "u",
        refreshed_at: 2,
      });
    }
    t.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p1",
      to: name,
      text: "hello",
    });
    const starts: string[] = [];
    const local = new Scripted();
    local.script.status = async () => ok("stopped");
    local.resume = async (ref) => {
      starts.push(ref.sessionId);
      return ok(undefined);
    };
    t.deps = {
      ...t.deps,
      runner: local,
      runnerFor: () => local,
      ensure: async () => ({ ok: true, value: undefined }),
    };
    return { t, starts };
  }

  test("a Done Engineer with a pending message is not resumed and gives no warning", async () => {
    const { t, starts } = gone("engineer", true);
    expect(await refresh(t)).toEqual([]);
    expect(starts).toEqual([]);
  });

  test("a Done Engineer at the limit gives no limit warning", async () => {
    const { t, starts } = gone("engineer", true, { resumes: LIMIT });
    expect(await refresh(t)).toEqual([]);
    expect(starts).toEqual([]);
  });

  test("a Done Engineer with a missing worktree gives no resume warning; the control does", async () => {
    const done = gone("engineer", true, { missing: true });
    expect(await refresh(done.t)).toEqual([]);
    expect(done.starts).toEqual([]);
    const control = gone("engineer", false, { missing: true });
    const warnings = await refresh(control.t);
    expect(warnings.some((w) => w.includes("worktree") && w.includes("is missing"))).toBe(true);
    expect(control.starts).toEqual([]);
  });

  test("an Engineer whose card is not Done is resumed", async () => {
    const { t, starts } = gone("engineer", false);
    await refresh(t);
    expect(starts).toEqual([SID]);
  });

  const others: ("em" | "tl")[] = ["em", "tl"];
  for (const role of others)
    test(`a gone ${role} with a pending message is resumed even if card A-1 is Done`, async () => {
      const { t, starts } = gone(role, true);
      await refresh(t);
      expect(starts).toEqual([SID]);
    });
});
