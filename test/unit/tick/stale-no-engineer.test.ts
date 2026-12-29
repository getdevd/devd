import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { noEngineer, staleCards } from "../../../src/tick/stale.ts";
import { stopWaiting } from "../../../src/tick/wait-stop.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const NOW = 1_800_000_000_000;

function rig() {
  const dir = tempDir();
  const clock = new FakeClock(NOW);
  const o = Store.open(join(dir, "devd.db"), clock);
  if (!o.ok) throw new Error(o.error.kind);
  const store = o.value;
  const life = { store, clock, runner: new StubRunner(), lockDir: dir, rolesDir: dir };
  const ctx = { store, life };
  const row = (id: string, startedAt: number, stopReason: string | null) => {
    store.insertSession({
      session_id: id,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: startedAt,
    });
    store.recordSessionExit(id, "stop");
    if (stopReason !== null) store.recordStopOfGone(id, "devd", stopReason);
  };
  const waitStop = (session: string, untilMin: number): number =>
    store.appendEvent("tick.wait-stop", {
      session,
      card: "A-1",
      project: "p",
      until: NOW + untilMin * MIN,
      reason: "x",
    });
  return { ctx, clock, store, row, waitStop };
}

describe("noEngineer reads the open wait stop", () => {
  test("holds while the stop is open, however late, and not without a stop", () => {
    const r = rig();
    r.row("s1", NOW, "waiting: x");
    expect(noEngineer(r.ctx, "A-1")).toBe(true);
    const stop = r.waitStop("s1", 20);
    expect(noEngineer(r.ctx, "A-1")).toBe(false);
    // No grace time: the resume of the stop is level-triggered, so an open stop holds the card.
    r.clock.advance(51 * MIN);
    expect(noEngineer(r.ctx, "A-1")).toBe(false);
    r.store.appendEvent("session.resume", { session: "s1", by: "tick", stop });
    expect(noEngineer(r.ctx, "A-1")).toBe(true);
  });

  test("an open stop on an older row does not hold the newest row", () => {
    const r = rig();
    r.row("old", NOW - MIN, "waiting: x");
    r.waitStop("old", 20);
    r.row("new", NOW, "waiting: y");
    expect(noEngineer(r.ctx, "A-1")).toBe(true);
  });

  test("a stop answered by a resume outside the wait rule does not hold", () => {
    const r = rig();
    r.row("s1", NOW, "idle 20 min");
    r.waitStop("s1", 20);
    r.store.appendEvent("session.resume", { session: "s1", by: "hand" });
    expect(noEngineer(r.ctx, "A-1")).toBe(true);
  });

  test("a later wait of a resumed session holds by the one open stop", async () => {
    const r = rig();
    const id = "00000000-0000-4000-8000-0000000000b1";
    r.store.insertSession({
      session_id: id,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: NOW,
    });
    const runner = new StubRunner();
    // No background job of the session runs.
    runner.activity = async () => ok({ quiet_s: 0, tool_running: false });
    runner.status_.set(id, "running");
    const wctx = {
      store: r.store,
      life: { ...r.ctx.life, runner },
      tally: newTally(),
      failed: false,
      calls: new TickCalls(r.clock),
    };
    r.store.setWait(id, "x", 20);
    await stopWaiting(wctx, "p");
    // A resume by hand leaves the stop open; the Engineer then waits for longer.
    r.clock.advance(5 * MIN);
    expect(r.store.markSessionResumed(id, {}, undefined, undefined, { by: "owner" })).toBe(true);
    runner.status_.set(id, "running");
    r.store.setWait(id, "y", 120);
    await stopWaiting(wctx, "p");
    expect(r.store.getSession(id)?.stop_reason).toBe("waiting: y");
    // Each wait has its own stop; the newest is the one open stop.
    const stops = r.store.eventsOfKind("tick.wait-stop");
    expect(stops).toHaveLength(2);
    r.clock.advance(300 * MIN);
    expect(noEngineer(r.ctx, "A-1")).toBe(false);
    r.store.appendEvent("session.resume", { session: id, by: "tick", stop: stops[1]?.id ?? 0 });
    expect(noEngineer(r.ctx, "A-1")).toBe(true);
  });
});

describe("the 6 h stale flag", () => {
  test("does not start for a waiting card", async () => {
    const r = rig();
    const states = [{ id: "s-progress", name: "In Progress" }];
    const fake = new FakeTracker(states);
    fake.put("A-1", "In Progress", "card", "", { project: "p" });
    const { factory } = fakeFactory({ c: fake });
    r.row("s1", NOW, "waiting: x");
    r.waitStop("s1", 20);
    const never = async (): Promise<never> => {
      throw new Error("no such call");
    };
    const ctx: TickCtx = {
      config: {
        connections: {
          c: {
            kind: "linear",
            workspace: "w",
            team: "A",
            api_key_env: "K",
            states: {
              ready: "Todo",
              in_progress: "In Progress",
              in_review: "In Review",
              done: "Done",
            },
          },
        },
        projects: { p: { repo: "/r", connection: "c" } },
      },
      env: { K: "k" },
      tracker: factory,
      store: r.store,
      unlocked: (body) => body(),
      lockLost: null,
      life: r.ctx.life,
      version: "0",
      seams: {
        scan: never,
        raiseCap: never,
        spawn: never,
        worker: { live: never, stopUnit: never },
      },
      tell: never,
      escalation: { to: ["tl", "em", "owner"], afterTicks: 3, noticesPerHour: 1000 },
      tally: newTally(),
      resumed: { landed: false },
      failed: false,
    };
    await staleCards(ctx, "p", []);
    expect(r.store.eventsOfKind("tick.stale-seen")).toHaveLength(0);
  });
});
