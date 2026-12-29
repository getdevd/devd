import { expect, test } from "bun:test";
import { hostname } from "node:os";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { stopWaiting } from "../../../src/tick/wait-stop.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-0000000000c1";
const T0 = 1_800_000_000_000;

/** A live Engineer of card A-1 on the worker `vm`, waiting on `until`. */
function world(until: string) {
  const dir = tempDir("devd-own-command-");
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
    machine: "vm",
    runtime: "fake",
    handle: ID,
    cwd: dir,
    status: "running",
    started_at: 1_000,
  });
  runner.status_.set(ID, "running");
  runner.activity = async () => ok({ quiet_s: 0, tool_running: false });
  store.setWait(ID, "the command", 30, until);
  const life = { store, runner, clock, lockDir: join(dir, "l"), rolesDir: join(dir, "r") };
  const live = async () => {
    throw new Error("unused live");
  };
  const liveReply: { result: "live"; running: boolean } = { result: "live", running: false };
  const verifyLive = async () => ok(liveReply);
  const ctx = () => ({
    store,
    life,
    tally: newTally(),
    failed: false,
    calls: new TickCalls(clock),
    seams: { worker: { live, verifyLive } },
  });
  /** A run of `command` started on another host by this session, with a pid HQ cannot test. */
  const start = (command: string) =>
    store.appendEvent("command.started", {
      card: "A-1",
      command,
      pid: 4242,
      host: `${hostname()}-worker`,
      session: ID,
    });
  return { store, runner, ctx, start };
}

test("own command: a wait on a ship in flight stops nothing in two passes", async () => {
  const w = world("command:ship");
  w.start("ship");
  for (let i = 0; i < 2; i++) await stopWaiting(w.ctx(), "p1");
  expect(w.runner.stops).toEqual([]);
  expect(w.store.eventsOfKind("tick.wait-stop")).toEqual([]);
});

for (const end of ["command.ok", "command.failed"]) {
  test(`own command: after ${end} the wait ends and the session runs`, async () => {
    const w = world("command:ship");
    w.start("ship");
    await stopWaiting(w.ctx(), "p1");
    w.store.appendEvent(end, { card: "A-1", command: "ship" });
    await stopWaiting(w.ctx(), "p1");
    expect(w.runner.stops).toEqual([]);
    expect(w.store.eventsOfKind("tick.wait-met").length).toBe(1);
    expect(w.store.runningSessions().length).toBe(1);
  });
}

test("own command: a wait on verify with no live verify is stopped as before", async () => {
  const w = world("command:verify");
  await stopWaiting(w.ctx(), "p1");
  expect(w.store.eventsOfKind("tick.wait-stop").length).toBe(1);
});
