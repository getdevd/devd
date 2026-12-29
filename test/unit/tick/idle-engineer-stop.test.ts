import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type {
  PaneReading,
  SessionError,
  SessionRef,
  StopOutcome,
} from "../../../src/sessions/runner.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { noEngineer } from "../../../src/tick/stale.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-000000000001";
const T0 = 1_000_000;
/** WAKE_AFTER_S plus WAKE_COOLDOWN_MS: 1200 s. */
const PENDING_GRACE_MS = 1_200_000;

type Reading = boolean | null;

class Rig extends StubRunner {
  /** Tool readings, one per activity call; the last one repeats. */
  readings: Reading[] = [false];
  reads = 0;
  quiet = 0;
  onRead: (n: number) => void = () => {};
  stopFails = false;
  override async activity(): Promise<Result<PaneReading, SessionError>> {
    const n = this.reads++;
    this.onRead(n);
    const tool = this.readings[Math.min(n, this.readings.length - 1)] ?? null;
    return ok({ quiet_s: this.quiet, tool_running: tool });
  }
  override async pane(): Promise<Result<string, SessionError>> {
    return ok("line one\nline two\n");
  }
  override async stop(s: SessionRef): Promise<Result<StopOutcome, SessionError>> {
    if (this.stopFails) return err({ kind: "stop-failed", detail: "boom" });
    return super.stop(s);
  }
}

async function setup(opts: { nudges?: number; idleFor?: number } = {}) {
  const dir = tempDir("devd-idle-eng-");
  const clock = new FakeClock(T0);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const runner = new Rig();
  store.insertSession({
    session_id: ID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "hq",
    runtime: "fake",
    handle: ID,
    cwd: dir,
    status: "running",
    started_at: 1_000,
  });
  runner.status_.set(ID, "running");
  for (let i = 0; i < (opts.nudges ?? 2); i++) {
    store.setIdleSince(ID, T0);
    store.takeNudge(ID, ["eng:A-1", ID], 2);
  }
  store.setIdleSince(ID, T0 - (opts.idleFor ?? 301) * 1000);
  const life = {
    store,
    runner,
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: join(dir, "roles"),
  };
  const ctx = { store, life, tally: newTally(), failed: false };
  const tick = async () => {
    const mod = await import("../../../src/tick/finish.ts");
    expect(mod.stopIdleEngineer).toBeDefined();
    await mod.stopIdleEngineer(ctx, "p1");
  };
  const wake = await import("../../../src/sessions/wake.ts");
  expect(wake.WAKE_COOLDOWN_MS).toBe(900_000);
  const asks = () =>
    store.messagesOf(["tl:p1"]).filter((m) => m.text.includes("stopped idle after 2 nudges."));
  const send = (text = "hi") =>
    store.addMessage({ kind: "session-tell", type: "message", from: "tl:p1", to: "eng:A-1", text });
  return { store, runner, clock, tick, asks, send, ctx };
}

describe("stopIdleEngineer", () => {
  test("stops once with exit reason idle and asks the TL once", async () => {
    const t = await setup();
    await t.tick();
    expect(t.store.getSession(ID)).toMatchObject({ status: "gone", exit_reason: "idle" });
    expect(t.runner.stops).toEqual([ID]);
    const asks = t.asks();
    expect(asks).toHaveLength(1);
    expect(asks[0]?.text).toContain("eng:A-1 stopped idle after 2 nudges. Pending messages: none.");
    expect(asks[0]?.text).toContain("line two");
    await t.tick();
    expect(t.runner.stops).toEqual([ID]);
    expect(t.asks()).toHaveLength(1);
  });

  test("does not stop on a short idle, one nudge, a tool, an unknown tool or an open ask", async () => {
    const cases: [string, Awaited<ReturnType<typeof setup>>][] = [
      ["299 s", await setup({ idleFor: 299 })],
      ["one nudge", await setup({ nudges: 1 })],
      ["tool", await setup()],
      ["unknown", await setup()],
      ["open ask", await setup()],
    ];
    cases[2]?.[1].runner.readings.push(true);
    cases[2]?.[1].runner.readings.splice(0, 1);
    cases[3]?.[1].runner.readings.splice(0, 1, null);
    cases[4]?.[1].store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "eng:A-1",
      to: "tl:p1",
      text: "q?",
    });
    for (const [name, t] of cases) {
      await t.tick();
      expect(t.store.getSession(ID)?.status, name).toBe("running");
      expect(t.runner.stops, name).toEqual([]);
      expect(t.asks(), name).toHaveLength(0);
    }
  });

  test("a tool alive for 2 h, and an unknown reading after 24 h, never stop", async () => {
    const a = await setup();
    a.runner.readings = [true];
    a.clock.advance(2 * 3_600_000);
    await a.tick();
    const b = await setup();
    b.runner.readings = [null];
    b.runner.quiet = 86_400;
    b.clock.advance(24 * 3_600_000);
    await b.tick();
    for (const t of [a, b]) {
      expect(t.store.getSession(ID)?.status).toBe("running");
      expect(t.asks()).toHaveLength(0);
    }
  });

  test("a card.done or a message that arrives before the lock defers the stop", async () => {
    const done = await setup();
    done.runner.onRead = () => done.store.appendEvent("card.done", { session: ID, card: "A-1" });
    await done.tick();
    const msg = await setup();
    msg.runner.onRead = () => msg.send();
    await msg.tick();
    for (const t of [done, msg]) {
      expect(t.store.getSession(ID)?.status).toBe("running");
      expect(t.store.getSession(ID)?.stopping_since).toBeNull();
      expect(t.runner.stops).toEqual([]);
    }
  });

  test("a pending message defers the stop until it is 1200 s old, and the ask lists it", async () => {
    const t = await setup();
    const id = t.send();
    t.clock.advance(PENDING_GRACE_MS - 1);
    await t.tick();
    expect(t.store.getSession(ID)?.status).toBe("running");
    t.clock.advance(1);
    await t.tick();
    expect(t.store.getSession(ID)?.exit_reason).toBe("idle");
    expect(t.asks()[0]?.text).toContain(`Pending messages: ${id}.`);
    expect(t.runner.stops).toEqual([ID]);
  });

  test("a message pending before the hook returned idle at MAX_BLOCKS waits for 20 min, then is listed", async () => {
    const t = await setup();
    const id = t.send();
    t.store.setBlocksInRow(ID, 8);
    t.clock.advance(PENDING_GRACE_MS - 1);
    await t.tick();
    expect(t.runner.stops).toEqual([]);
    t.clock.advance(1);
    await t.tick();
    expect(t.runner.stops).toEqual([ID]);
    expect(t.asks()[0]?.text).toContain(`Pending messages: ${id}.`);
  });

  test("an acked message defers nothing; one stored in a wake cooldown still waits 20 min", async () => {
    const acked = await setup();
    const first = acked.send();
    expect(acked.store.ackMessages([first], ["eng:A-1"]).ok).toBe(true);
    await acked.tick();
    expect(acked.runner.stops).toEqual([ID]);
    expect(acked.asks()[0]?.text).toContain("Pending messages: none.");
    const cooled = await setup();
    cooled.store.recordWake(ID, []);
    cooled.clock.advance(1_000);
    cooled.send();
    cooled.clock.advance(PENDING_GRACE_MS - 1_001);
    await cooled.tick();
    expect(cooled.runner.stops).toEqual([]);
    cooled.clock.advance(1_001);
    await cooled.tick();
    expect(cooled.runner.stops).toEqual([ID]);
  });

  test("a tool reading that turns true or null before the stop clears the mark", async () => {
    for (const second of [true, null]) {
      const t = await setup();
      t.runner.readings = [false, second];
      await t.tick();
      expect(t.runner.stops).toEqual([]);
      expect(t.asks()).toHaveLength(0);
      expect(t.store.getSession(ID)?.stopping_since).toBeNull();
      expect(t.store.getSession(ID)?.status).toBe("running");
    }
  });

  test("a failed stop sends no ask; a later stop sends exactly one", async () => {
    const t = await setup();
    t.runner.stopFails = true;
    await t.tick();
    expect(t.asks()).toHaveLength(0);
    expect(t.store.getSession(ID)?.stopping_since).toBeNull();
    t.runner.stopFails = false;
    await t.tick();
    await t.tick();
    expect(t.asks()).toHaveLength(1);
    expect(t.store.getSession(ID)?.exit_reason).toBe("idle");
  });

  test("a stopped-idle card is not treated as an unfinished card that needs an Engineer", async () => {
    const t = await setup();
    await t.tick();
    expect(t.store.hasCardDone("A-1")).toBe(false);
    expect(noEngineer(t.ctx, "A-1")).toBe(true);
    expect(t.store.blockedReason(ID)).toBeNull();
  });
});

describe("tick idle nudges", () => {
  const nudge = async (t: Awaited<ReturnType<typeof setup>>) => {
    const { nudgeIdleEngineer } = await import("../../../src/tick/finish.ts");
    expect(typeof nudgeIdleEngineer).toBe("function");
    await nudgeIdleEngineer(t.ctx, "p1");
  };
  test.each([true, null])(
    "a %s tool reading defers reminders without consuming a nudge",
    async (tool) => {
      const t = await setup({ nudges: 0 });
      t.runner.readings = [tool];
      await nudge(t);
      expect(t.store.pendingMessages(["eng:A-1", ID])).toHaveLength(0);
      expect(t.store.getSession(ID)?.nudges_in_attempt).toBe(0);
      t.runner.readings = [false];
      await nudge(t);
      expect(t.store.pendingMessages(["eng:A-1", ID])).toHaveLength(1);
      expect(t.store.getSession(ID)?.nudges_in_attempt).toBe(1);
    },
  );

  test("two stored reminders then the existing stop, with no immediate duplicate", async () => {
    const t = await setup({ nudges: 0 });
    for (let count = 1; count <= 2; count++) {
      await nudge(t);
      await nudge(t);
      expect(t.store.getSession(ID)?.nudges_in_attempt).toBe(count);
      const pending = t.store.pendingMessages(["eng:A-1", ID]);
      expect(pending).toHaveLength(1);
      expect(pending[0]?.text).toContain("Card A-1 is not finished");
      const events = t.store.sessionEvents(ID).filter((e) => e.kind === "session.nudged");
      expect(events.at(-1)?.data).toEqual({
        session: ID,
        card: "A-1",
        count,
        message: pending[0]?.id ?? null,
      });
      expect(t.store.sessionEvents(ID).filter((e) => e.kind === "session.nudged")).toHaveLength(
        count,
      );
      expect(
        t.store.ackMessages(
          pending.map((m) => m.id),
          ["eng:A-1", ID],
        ).ok,
      ).toBe(true);
      t.store.setIdleSince(ID, t.clock.now() - 301_000);
    }
    await nudge(t);
    await t.tick();
    expect(t.store.getSession(ID)?.status).toBe("gone");
    expect(t.asks()).toHaveLength(1);
    expect(t.store.sessionEvents(ID).filter((e) => e.kind === "session.nudged")).toHaveLength(2);
  });
  test.each(["card.done", "card.blocked", "ask", "message", "young", "stopping"])(
    "%s suppresses the reminder",
    async (kind) => {
      const t = await setup({ nudges: 0 });
      if (kind.startsWith("card.")) t.store.appendEvent(kind, { session: ID, card: "A-1" });
      if (kind === "ask")
        t.store.addMessage({
          kind: "session-ask",
          type: "ask",
          from: "eng:A-1",
          to: "tl:p1",
          text: "wait",
        });
      if (kind === "message") t.send();
      if (kind === "young") t.store.setIdleSince(ID, t.clock.now());
      if (kind === "stopping") t.store.markStopping(ID, () => true);
      await nudge(t);
      expect(t.store.getSession(ID)?.nudges_in_attempt).toBe(0);
      expect(t.store.sessionEvents(ID).filter((e) => e.kind === "session.nudged")).toHaveLength(0);
    },
  );
  test.each(["prompt", "stopping", "gone"])("fresh transaction rejects %s race", async (kind) => {
    const t = await setup({ nudges: 0 });
    const taken = t.store.nudgeIdle(ID, ["eng:A-1", ID], 2, "reminder", 300_000, () => {
      if (kind === "prompt") t.store.setIdleSince(ID, null);
      if (kind === "stopping") t.store.markStopping(ID, () => true);
      if (kind === "gone") t.store.recordSessionExit(ID, "stop");
    });
    expect(taken).toBe(false);
    expect(t.store.getSession(ID)?.nudges_in_attempt).toBe(0);
    expect(t.store.pendingMessages(["eng:A-1", ID])).toHaveLength(0);
  });
  test("message failure rolls back count, idle and event; retry queues once", async () => {
    const t = await setup({ nudges: 0 });
    const before = t.store.getSession(ID);
    const original = t.store.addMessage;
    t.store.addMessage = () => {
      throw new Error("insert failed");
    };
    expect(() => t.store.nudgeIdle(ID, ["eng:A-1", ID], 2, "reminder", 300_000)).toThrow(
      "insert failed",
    );
    expect(t.store.getSession(ID)).toEqual(before);
    expect(t.store.sessionEvents(ID).filter((e) => e.kind === "session.nudged")).toHaveLength(0);
    t.store.addMessage = original;
    await nudge(t);
    expect(t.store.pendingMessages(["eng:A-1", ID])).toHaveLength(1);
    expect(t.store.getSession(ID)?.nudges_in_attempt).toBe(1);
  });
});
