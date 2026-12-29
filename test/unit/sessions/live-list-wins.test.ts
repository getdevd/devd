import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import {
  type LifecycleDeps,
  resumeSession,
  stopSessionLocked,
} from "../../../src/sessions/lifecycle.ts";
import type {
  ScanReads,
  SessionError,
  SessionRef,
  SessionStatus,
  StopOutcome,
} from "../../../src/sessions/runner.ts";
import { endDeadRows } from "../../../src/tick/dead-rows.ts";
import { checkOrphans } from "../../../src/tick/orphans.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-0000000000c1";
const OTHER = "00000000-0000-4000-8000-0000000000c2";
const MACHINE = "f";
const HASH = "a".repeat(64);

type List = "holds" | "lacks" | "fails";

/** A worker whose status, stop and live list the test sets. */
class Worker extends StubRunner {
  status1: SessionStatus = "stopped";
  stopAnswer: StopOutcome = "already-ended";
  list: List = "holds";
  resumeAnswer: "running" | "other-hash" = "running";
  override async status() {
    return ok(this.status1);
  }
  override async stop() {
    return ok(this.stopAnswer);
  }
  override async scan(sessions: readonly SessionRef[]) {
    return ok(sessions.map((s): ScanReads => ({ sessionId: s.sessionId, status: ok("stopped") })));
  }
  override async machineSessions() {
    if (this.list === "fails") return err<SessionError>({ kind: "status-failed", detail: "ssh" });
    return ok(
      this.list === "holds"
        ? [{ sessionId: ID, name: "eng:A-1", pid: null, cwd: null, machine: MACHINE }]
        : [],
    );
  }
}

function rig(status: "running" | "gone" = "running") {
  const clock = new FakeClock(1_700_000_000_000);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const inner = new Worker();
  const worker = Object.assign(inner, {
    async resume(s: SessionRef) {
      inner.resumes.push(s.sessionId);
      return ok({
        alreadyRunning: true,
        secretHash: inner.resumeAnswer === "running" ? HASH : "b".repeat(64),
      });
    },
  });
  const add = (id: string, card: string, name: string, st: "running" | "gone") => {
    store.insertSession({
      session_id: id,
      name,
      role: "engineer",
      card_id: card,
      project: null,
      machine: MACHINE,
      runtime: "claude",
      handle: id,
      cwd: tempDir(),
      status: "running",
      started_at: clock.now() - 10_000,
    });
    if (st === "gone") store.recordSessionExit(id, null);
  };
  add(ID, "A-1", "eng:A-1", status);
  store.setSessionSecretHash(ID, HASH);
  const machines = { [MACHINE]: { slots: 3, ssh: { host: "h", user: "u", key: "/k" } } };
  const life: LifecycleDeps = {
    store,
    runner: worker,
    runnerFor: () => worker,
    machines,
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
  };
  const none = async () => ({ exitCode: 0, stdout: "", stderr: "" });
  const nowhere = async () => {
    throw new Error("no worker");
  };
  const ctx: TickCtx = {
    config: { machines },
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
      worker: {
        live: async () =>
          worker.list === "fails"
            ? ok({ result: "failed", reason: "ssh" })
            : ok({
                result: "ok",
                sessions: liveIds.map((session_id) => ({ session_id, name: "x" })),
                foreign: [],
                load1: 0.1,
                cores: 4,
              }),
        stopUnit: nowhere,
      },
    },
    escalation: { to: [], afterTicks: 1 },
    tell: none,
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const liveIds: string[] = [ID];
  store.setMachinePower({ machine: MACHINE, state: "running", changed_at: 0, idle_polls: 0 });
  return { clock, store, worker, life, ctx, add, liveIds };
}

const exits = (r: ReturnType<typeof rig>) => r.store.eventsOfKind("session.exit");
const held = (r: ReturnType<typeof rig>) => r.store.eventsOfKind("session.exit-held");

// Criterion 1: the exit writers.
test("stopSessionLocked: a stopped read with the unit listed writes no exit", async () => {
  const r = rig();
  const res = await stopSessionLocked(ID, r.life);
  expect(res.ok && res.value.warnings).toHaveLength(1);
  expect(r.store.getSession(ID)?.status).toBe("running");
  expect(exits(r)).toHaveLength(0);
  expect(held(r)).toHaveLength(1);
  expect(held(r)[0]?.data).toMatchObject({ session: ID, machine: MACHINE });
});

test("stopSessionLocked: an already-ended stop with the unit listed writes no exit", async () => {
  const r = rig();
  r.worker.status1 = "running";
  const res = await stopSessionLocked(ID, r.life);
  expect(res.ok && res.value.warnings).toHaveLength(1);
  expect(r.store.getSession(ID)?.status).toBe("running");
  expect(exits(r)).toHaveLength(0);
  expect(held(r)).toHaveLength(1);
  expect(held(r)[0]?.data.caller).toBe("stopSessionLocked");
});

test("stopSessionLocked: a list that lacks the unit ends the row with a null reason", async () => {
  const r = rig();
  r.worker.list = "lacks";
  await stopSessionLocked(ID, r.life);
  expect(r.store.getSession(ID)?.status).toBe("gone");
  expect(exits(r)).toHaveLength(1);
  expect(r.store.getSession(ID)?.exit_reason).toBeNull();
  expect(held(r)).toHaveLength(0);
});

test("stopSessionLocked: a failed list read writes no exit", async () => {
  const r = rig();
  r.worker.list = "fails";
  await stopSessionLocked(ID, r.life);
  expect(r.store.getSession(ID)?.status).toBe("running");
  expect(exits(r)).toHaveLength(0);
});

test("endDeadRows: two dead reads with the unit listed write no exit", async () => {
  const r = rig();
  for (let i = 0; i < 2; i++) {
    r.clock.advance(60_000);
    await endDeadRows(r.ctx);
  }
  expect(r.store.getSession(ID)?.status).toBe("running");
  expect(exits(r)).toHaveLength(0);
  expect(held(r)).toHaveLength(1);
  expect(held(r)[0]?.data.caller).toBe("endDeadRows");
});

test("endDeadRows: a list that lacks the unit ends the row; a failed list does not", async () => {
  const failed = rig();
  failed.worker.list = "fails";
  for (let i = 0; i < 2; i++) {
    failed.clock.advance(60_000);
    await endDeadRows(failed.ctx);
  }
  expect(exits(failed)).toHaveLength(0);
  const lacks = rig();
  lacks.worker.list = "lacks";
  for (let i = 0; i < 2; i++) {
    lacks.clock.advance(60_000);
    await endDeadRows(lacks.ctx);
  }
  expect(lacks.store.getSession(ID)?.status).toBe("gone");
  expect(exits(lacks)).toHaveLength(1);
});

// Criterion 2: the resume answer.
test("a resume answered alreadyRunning with HQ's hash restores the row and wakes it once", async () => {
  const r = rig("gone");
  const res = await resumeSession({ session: ID, message: undefined, env: {} }, r.life);
  expect(res.ok).toBe(true);
  const row = r.store.getSession(ID);
  expect(row?.status).toBe("running");
  expect(row?.exit_reason).toBeNull();
  const resumes = r.store.eventsOfKind("session.resume");
  expect(resumes).toHaveLength(1);
  expect(resumes[0]?.data.by).toBe("live-list");
  expect(r.store.eventsOfKind("session.resume-refused")).toHaveLength(0);
  expect(r.store.eventsOfKind("tick.error")).toHaveLength(0);
  expect(r.store.pendingMessages(["eng:A-1", ID])).toHaveLength(1);
});

test("a resume answered with another hash takes it and sends no wake message", async () => {
  const r = rig("gone");
  r.worker.resumeAnswer = "other-hash";
  const res = await resumeSession({ session: ID, message: undefined, env: {} }, r.life);
  expect(res.ok).toBe(true);
  expect(r.store.sessionSecretHash(ID)).toBe("b".repeat(64));
  expect(r.store.pendingMessages(["eng:A-1", ID])).toHaveLength(0);
});

// Criterion 3: the orphan check.
const NON_UUID = ["tl-devd", "q-acmeco-main-462"];

test("checkOrphans restores a listed gone row once", async () => {
  const r = rig("gone");
  await checkOrphans(r.ctx);
  expect(r.store.getSession(ID)?.status).toBe("running");
  expect(r.store.pendingMessages(["eng:A-1", ID])).toHaveLength(1);
  expect(r.store.eventsOfKind("session.resume")).toHaveLength(1);
  r.clock.advance(11 * 60_000);
  await checkOrphans(r.ctx);
  expect(r.store.pendingMessages(["eng:A-1", ID])).toHaveLength(1);
  expect(r.store.eventsOfKind("session.resume")).toHaveLength(1);
});

test("checkOrphans leaves a row that devd ended, a done card, a missing row and non-UUID ids", async () => {
  const r = rig("gone");
  r.store.insertSession({
    session_id: OTHER,
    name: "eng:B-1",
    role: "engineer",
    card_id: "B-1",
    project: null,
    machine: MACHINE,
    runtime: "claude",
    handle: OTHER,
    cwd: "/w",
    status: "running",
    started_at: r.clock.now() - 10_000,
  });
  r.store.recordSessionExit(OTHER, "stop");
  // The first row's card is done after its start.
  r.clock.advance(1_000);
  r.store.appendEvent("card.done", { card: "A-1" });
  r.liveIds.push(OTHER, "00000000-0000-4000-8000-0000000000c3", ...NON_UUID);
  await checkOrphans(r.ctx);
  expect(r.store.getSession(ID)?.status).toBe("gone");
  expect(r.store.getSession(OTHER)?.status).toBe("gone");
  expect(r.store.eventsOfKind("session.resume")).toHaveLength(0);
  expect(r.store.pendingMessages(["eng:A-1", ID, "eng:B-1", OTHER])).toHaveLength(0);
});

// Criterion 4: the box ledger.
test("a restored row counts in the box ledger", async () => {
  const build = () => {
    const r = rig("gone");
    const a = "00000000-0000-4000-8000-0000000000d1";
    const b = "00000000-0000-4000-8000-0000000000d2";
    const c = "00000000-0000-4000-8000-0000000000d3";
    r.add(a, "R-1", "eng:R-1", "running");
    r.add(b, "R-2", "eng:R-2", "running");
    r.add(c, "R-3", "eng:R-3", "gone");
    return { r, c };
  };
  const copyA = build();
  expect(
    (await resumeSession({ session: copyA.c, message: undefined, env: {} }, copyA.r.life)).ok,
  ).toBe(true);
  const copyB = build();
  await checkOrphans(copyB.r.ctx);
  expect(copyB.r.store.runningSessions().filter((s) => s.session_id === ID)).toHaveLength(1);
  const refused = await resumeSession(
    { session: copyB.c, message: undefined, env: {} },
    copyB.r.life,
  );
  expect(!refused.ok && refused.error.kind === "refused" && refused.error.full === true).toBe(true);
  expect(!refused.ok && refused.error.kind === "refused" && refused.error.reason).toContain(
    "f: full (eng:A-1, eng:R-1, eng:R-2)",
  );
});
