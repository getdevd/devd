import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { admit } from "../../../src/sessions/admit.ts";
import { type LifecycleDeps, resumeSessionLocked } from "../../../src/sessions/lifecycle.ts";
import { hashSessionSecret, SESSION_SECRET_VARIABLE } from "../../../src/sessions/secret.ts";
import { isParked } from "../../../src/tick/park.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-000000000001";
const T0 = 1_000_000;
const MIN = 60_000;

async function setup(watchdog?: NonNullable<Config["watchdog"]>) {
  const dir = tempDir("devd-no-progress-");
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
    machine: "hq",
    runtime: "fake",
    handle: ID,
    cwd: dir,
    status: "running",
    started_at: T0,
  });
  runner.status_.set(ID, "running");
  // An open card in the cache, so only the park keeps the tick from resuming the Engineer.
  store.upsertTrackerCard({
    connection: "c",
    linear_id: LinearId.parse("A-1"),
    title: "t",
    state_id: "In Progress",
    state_name: "In Progress",
    url: "",
    refreshed_at: T0,
  });
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    clock,
    ensure: async () => ok(undefined),
    lockDir: join(dir, "locks"),
    rolesDir: join(dir, "roles"),
  };
  const parsed = Config.safeParse({
    projects: { p1: { repo: "/r/o/p" } },
    ...(watchdog === undefined ? {} : { watchdog }),
  });
  // A base without the watchdog keys refuses them here, by assertion.
  expect(parsed.success).toBe(true);
  const config = parsed.success ? parsed.data : Config.parse({});
  const ctx = { store, life, config, tally: newTally(), failed: false };
  const pass = async () => {
    const mod = await import("../../../src/tick/watchdog.ts").catch(() => null);
    expect(mod?.stopNoProgress).toBeDefined();
    await mod?.stopNoProgress(ctx, "p1");
  };
  // The whole tick: a scan row says the stopped Engineer is gone, so every resume rule may act.
  const tickCtx: TickCtx = {
    config,
    tracker: () => {
      throw new Error("no tracker");
    },
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: {},
    seams: {
      scan: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          rows: [{ card_id: "A-1", machine: "hq", attention: "gone", exit_reason: null }],
        }),
        stderr: "",
      }),
      raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      worker: {
        live: async () => {
          throw new Error("no worker");
        },
        stopUnit: async () => {
          throw new Error("no worker");
        },
      },
    },
    escalation: { to: [], afterTicks: 1 },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const tick = () => produceRules("p1", tickCtx);
  const told = () => store.messagesOf(["tl:p1"]).filter((m) => m.text.includes("no progress for"));
  return { store, runner, clock, pass, tick, told, life };
}

describe("stopNoProgress", () => {
  test("each progress event moves the last-progress time; a nudge and an alert do not", async () => {
    const t = await setup();
    expect(typeof t.store.progressAt).toBe("function");
    const events: [string, Record<string, string>][] = [
      ["ship.pushed", { card: "A-1" }],
      ["verify.released", { card: "A-1" }],
      ["verify.failed", { card: "A-1" }],
      ["review.verdict", { card: "A-1" }],
      ["ship.call", { card: "A-1" }],
      ["card.done", { card: "A-1" }],
      ["ask.sent", { session: ID }],
      ["card.blocked", { card: "A-1" }],
      ["proof.posted", { card: "A-1" }],
      ["card.commented", { card: "A-1" }],
    ];
    for (const [kind, data] of events) {
      t.clock.advance(MIN);
      const before = t.store.progressAt(ID);
      t.store.appendEvent(kind, data);
      expect(t.store.progressAt(ID), kind).toBe(t.clock.now());
      expect(t.store.progressAt(ID), kind).not.toBe(before);
    }
    const at = t.store.progressAt(ID);
    t.clock.advance(MIN);
    t.store.appendEvent("session.nudged", { session: ID, card: "A-1" });
    t.store.appendEvent("tick.stuck-seen", { card: "A-1" });
    expect(t.store.progressAt(ID)).toBe(at);
  });

  test("stops at 30 minutes once, parks the card, tells the TL once, and repeats nothing", async () => {
    const t = await setup();
    t.clock.advance(29 * MIN);
    await t.pass();
    expect(t.runner.stops).toEqual([]);
    t.clock.advance(MIN);
    await t.pass();
    expect(t.runner.stops).toEqual([ID]);
    expect(t.store.getSession(ID)).toMatchObject({ status: "gone", stop_actor: "tick" });
    expect(isParked(t.store, "A-1", "p1")).toBe(true);
    const park = t.store.latestParkEvent("A-1", "p1");
    expect(park?.data.reason).toBe("no progress for 30 minutes");
    expect(t.told()).toHaveLength(1);
    expect(t.store.messagesOf(["tl:p1"])).toHaveLength(1);
    for (let i = 0; i < 3; i++) {
      t.clock.advance(MIN);
      await t.pass();
    }
    expect(t.runner.stops).toEqual([ID]);
    expect(t.told()).toHaveLength(1);
    expect(t.store.eventsOfKind("card.parked")).toHaveLength(1);
  });

  test("progress keeps the Engineer running", async () => {
    const t = await setup();
    t.clock.advance(25 * MIN);
    t.store.appendEvent("review.verdict", { card: "A-1" });
    t.clock.advance(25 * MIN);
    await t.pass();
    expect(t.runner.stops).toEqual([]);
    t.clock.advance(5 * MIN);
    await t.pass();
    expect(t.runner.stops).toEqual([ID]);
  });

  test("the tick does not resume; a TL resume starts it and the clock restarts", async () => {
    const t = await setup();
    t.clock.advance(30 * MIN);
    await t.tick();
    expect(t.store.getSession(ID)?.status).toBe("gone");
    expect(t.runner.stops).toEqual([ID]);
    for (let i = 0; i < 3; i++) {
      t.clock.advance(31 * MIN);
      await t.tick();
    }
    expect(t.store.getSession(ID)?.status).toBe("gone");
    expect(t.runner.resumes).toEqual([]);
    expect(t.runner.stops).toEqual([ID]);
    expect(t.told()).toHaveLength(1);
    // Without the park the same tick does resume it: the park alone holds.
    t.store.appendEvent("card.unparked", { card: "A-1", project: "p1", by: "test" });
    t.clock.advance(31 * MIN);
    await t.tick();
    expect(t.runner.resumes).toEqual([ID]);
    t.store.recordSessionExit(ID, "stop");
    // The unit of the exited row ended with it.
    t.runner.status_.set(ID, "stopped");
    t.runner.resumes.length = 0;
    t.store.appendEvent("card.parked", {
      card: "A-1",
      project: "p1",
      reason: "r",
      by: "tick",
      cause: "no-progress",
    });
    t.store.insertSession({
      session_id: "tl-1",
      name: "tl:p1",
      role: "tl",
      card_id: null,
      project: "p1",
      machine: "hq",
      runtime: "fake",
      handle: "tl-1",
      cwd: tempDir(),
      status: "running",
      started_at: T0,
    });
    t.store.setSessionSecretHash("tl-1", hashSessionSecret("s3cret"));
    const res = await resumeSessionLocked(
      {
        session: ID,
        message: undefined,
        env: { DEVD_SESSION_ID: "tl-1", [SESSION_SECRET_VARIABLE]: "s3cret" },
      },
      t.life,
      undefined,
      true,
    );
    expect(res.ok).toBe(true);
    expect(t.runner.resumes).toEqual([ID]);
    expect(t.store.getSession(ID)?.status).toBe("running");
    expect(isParked(t.store, "A-1", "p1")).toBe(false);
    expect(t.store.progressAt(ID)).toBe(t.clock.now());
    t.clock.advance(29 * MIN);
    await t.tick();
    expect(t.store.getSession(ID)?.status).toBe("running");
    t.clock.advance(MIN);
    await t.tick();
    expect(t.store.getSession(ID)?.status).toBe("gone");
    expect(t.runner.stops).toEqual([ID, ID]);
  });

  test("the park of the rule yields to a resume and holds against a new spawn", async () => {
    const t = await setup();
    t.clock.advance(30 * MIN);
    await t.pass();
    const row = t.store.getSession(ID);
    if (row === null) throw new Error("session");
    expect(admit("resume", row, { store: t.store })).toBeNull();
    expect(admit("spawn", row, { store: t.store })).toContain("is parked in project p1");
  });

  test("an open waiting window and an exempt card hold the rule", async () => {
    const waiting = await setup();
    waiting.store.setWait(ID, "a key", 240);
    waiting.clock.advance(120 * MIN);
    await waiting.pass();
    const exempt = await setup({ exempt_cards: ["A-1"] });
    exempt.clock.advance(120 * MIN);
    await exempt.pass();
    for (const t of [waiting, exempt]) {
      expect(t.runner.stops).toEqual([]);
      expect(t.store.getSession(ID)?.status).toBe("running");
      expect(isParked(t.store, "A-1", "p1")).toBe(false);
      expect(t.told()).toHaveLength(0);
    }
  });

  test("the set minutes apply, and 0 turns the rule off", async () => {
    const short = await setup({ minutes: 5 });
    short.clock.advance(5 * MIN);
    await short.pass();
    expect(short.runner.stops).toEqual([ID]);
    const off = await setup({ minutes: 0 });
    off.clock.advance(24 * 60 * MIN);
    await off.pass();
    expect(off.runner.stops).toEqual([]);
    expect(off.store.getSession(ID)?.status).toBe("running");
  });

  describe("a running verify", () => {
    const CARD = CardId.parse("A-1");
    test("holds the stop while it is open, and nothing is parked or queued", async () => {
      const t = await setup();
      t.store.admitVerify(CARD);
      t.clock.advance(40 * MIN);
      await t.pass();
      expect(t.runner.stops).toEqual([]);
      expect(isParked(t.store, "A-1", "p1")).toBe(false);
      expect(t.store.messagesOf(["tl:p1"])).toHaveLength(0);
    });

    test("without an open verify the Engineer is stopped and parked", async () => {
      const t = await setup();
      t.clock.advance(40 * MIN);
      await t.pass();
      expect(t.runner.stops).toEqual([ID]);
      expect(isParked(t.store, "A-1", "p1")).toBe(true);
    });

    test("the clock restarts when the verify closes", async () => {
      const t = await setup();
      const admitted = t.store.admitVerify(CARD).admitted;
      if (admitted === null) throw new Error("verify not admitted");
      t.clock.advance(40 * MIN);
      t.store.settleVerify(CARD, admitted, false);
      t.clock.advance(10 * MIN);
      await t.pass();
      expect(t.runner.stops).toEqual([]);
      t.clock.advance(25 * MIN);
      await t.pass();
      expect(t.runner.stops).toEqual([ID]);
    });

    test("an open verify of another card does not hold the stop", async () => {
      const t = await setup();
      t.store.admitVerify(CardId.parse("B-2"));
      t.clock.advance(40 * MIN);
      await t.pass();
      expect(t.runner.stops).toEqual([ID]);
    });
  });
});
