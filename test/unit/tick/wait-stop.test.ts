import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { WorkerCallError, WorkerClient } from "../../../src/remote/worker.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { heldByStop, stopWaiting } from "../../../src/tick/wait-stop.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-000000000001";
const T0 = 1_800_000_000_000;

function world(machine = "hq") {
  const dir = tempDir("devd-wait-stop-");
  const clock = new FakeClock(T0);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const runner = new StubRunner();
  store.insertSession({
    session_id: ID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine,
    runtime: "fake",
    handle: ID,
    cwd: dir,
    status: "running",
    started_at: 1_000,
  });
  runner.status_.set(ID, "running");
  // By default the session runs no background job of its own.
  runner.activity = async () => ok({ quiet_s: 0, tool_running: false });
  const life = { store, runner, clock, lockDir: join(dir, "l"), rolesDir: join(dir, "r") };
  const ctx = () => ({
    store,
    life,
    tally: newTally(),
    failed: false,
    calls: new TickCalls(clock),
  });
  return { store, clock, runner, ctx };
}

test("an Engineer with an open wait is stopped once, so its slot is free", async () => {
  const w = world();
  w.store.setWait(ID, "the nightly build", 30);
  await stopWaiting(w.ctx(), "p1");
  expect(w.runner.stops.length).toBe(1);
  expect(w.store.runningSessions()).toEqual([]);
  expect(heldByStop(w.ctx(), ID)).toBeDefined();
  await stopWaiting(w.ctx(), "p1");
  expect(w.runner.stops.length).toBe(1);
});

test("an Engineer with no wait is not stopped", async () => {
  const w = world();
  await stopWaiting(w.ctx(), "p1");
  expect(w.runner.stops).toEqual([]);
});

const LIVE_RUNNING: { result: "live"; running: boolean } = { result: "live", running: true };
const DOWN: WorkerCallError = { kind: "no-answer", detail: "down" };

/** A world whose Engineer runs on the worker `vm`, with `verifyLive` answering as given. */
function onWorker(verifyLive: NonNullable<WorkerClient["verifyLive"]>) {
  const w = world("vm");
  w.store.setWait(ID, "the full verification", 30);
  const live = async () => {
    throw new Error("unused live");
  };
  const ctx = { ...w.ctx(), seams: { worker: { live, verifyLive } } };
  return { w, ctx };
}

const noStop = (w: ReturnType<typeof world>) => {
  expect(w.runner.stops).toEqual([]);
  expect(w.store.eventsOfKind("tick.wait-stop")).toEqual([]);
  expect(w.store.eventsOfKind("tick.act").filter((e) => e.data.action === "stop")).toEqual([]);
};

test("an open verify row of the card keeps the Engineer from being stopped", async () => {
  const w = world();
  w.store.setWait(ID, "the full verification", 30);
  w.store.admitVerify(CardId.parse("A-1"), process.pid);
  await stopWaiting(w.ctx(), "p1");
  noStop(w);
});

test("a worker whose verify-live reply says running keeps the Engineer from being stopped", async () => {
  const { w, ctx } = onWorker(async () => ok(LIVE_RUNNING));
  await stopWaiting(ctx, "p1");
  noStop(w);
});

test("a worker that cannot be read keeps the Engineer from being stopped", async () => {
  const { w, ctx } = onWorker(async () => err(DOWN));
  await stopWaiting(ctx, "p1");
  noStop(w);
});

/** The world with a runner that reads the given activity of the session. */
function withJob(read: boolean | null | "fail") {
  const w = world();
  const state = { read };
  w.runner.activity = async () =>
    state.read === "fail"
      ? err({ kind: "pane-failed", detail: "gone" })
      : ok({ quiet_s: 0, tool_running: state.read });
  return { w, state };
}

const kept = (w: ReturnType<typeof world>) => w.store.eventsOfKind("tick.wait-kept");

test("own job: a time wait with a running job is not stopped, and three passes store one event", async () => {
  const { w } = withJob(true);
  w.store.setWait(ID, "the live check", 30, "time:1900000000");
  for (let i = 0; i < 3; i++) await stopWaiting(w.ctx(), "p1");
  noStop(w);
  expect(kept(w)).toHaveLength(1);
});

test("own job: when the job ends before the time, the wait is cleared and the session stays", async () => {
  const { w, state } = withJob(true);
  w.store.setWait(ID, "the live check", 30, "time:1900000000");
  await stopWaiting(w.ctx(), "p1");
  state.read = false;
  await stopWaiting(w.ctx(), "p1");
  noStop(w);
  expect(w.store.runningSessions()[0]?.wait_reason).toBeNull();
});

test("own job: when the time passes first, the session gets its one wake message", async () => {
  const { w } = withJob(true);
  w.store.setWait(ID, "the live check", 30, "time:1900000000");
  await stopWaiting(w.ctx(), "p1");
  w.clock.advance(31 * 60_000);
  await stopWaiting(w.ctx(), "p1");
  await stopWaiting(w.ctx(), "p1");
  noStop(w);
  expect(w.store.eventsOfKind("tick.wait-stop")).toEqual([]);
  const msgs = w.store.pendingMessages(["eng:A-1", ID]);
  expect(msgs.filter((m) => m.message_kind === "wait-ended")).toHaveLength(1);
});

test("own job: an unreadable activity keeps the session and stores no event", async () => {
  for (const read of [null, "fail"] satisfies ("fail" | null)[]) {
    const { w } = withJob(read);
    w.store.setWait(ID, "the live check", 30, "time:1900000000");
    await stopWaiting(w.ctx(), "p1");
    noStop(w);
    expect(kept(w)).toEqual([]);
  }
});

test("own job: a time wait and no job is stopped, as before", async () => {
  const { w } = withJob(false);
  w.store.setWait(ID, "the live check", 30, "time:1900000000");
  await stopWaiting(w.ctx(), "p1");
  expect(w.runner.stops.length).toBe(1);
});

test("own job: a wait on a dependency with a running job is stopped, as before", async () => {
  const { w } = withJob(true);
  w.store.setWait(ID, "the other card", 30, "dependency:A-2");
  await stopWaiting(w.ctx(), "p1");
  expect(w.runner.stops.length).toBe(1);
  expect(kept(w)).toEqual([]);
});
