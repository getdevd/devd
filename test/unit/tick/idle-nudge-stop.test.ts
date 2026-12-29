/** An idle Engineer gets one nudge, then a stop that keeps its card started, with a repeat limit. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import type { PaneReading, SessionRef, SessionSpec } from "../../../src/sessions/runner.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { specPass, VALID_CARD_TEXT } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const T0 = 1_800_000_000_000;
const IDLE = "A-1";
const READY = "A-2";

/** A pane with no running tool whose text can be changed to play a sign of progress. */
class QuietRunner extends StubRunner {
  text = "prompt";
  readonly firstMessages: string[] = [];
  override async resume(s: SessionRef, spec?: SessionSpec) {
    this.firstMessages.push(spec?.firstMessage ?? "");
    return super.resume(s);
  }
  override async activity() {
    const reading: PaneReading = { tool_running: false, quiet_s: 999 };
    return ok(reading);
  }
  override async pane() {
    return ok(this.text);
  }
}

type Opts = { watchdog?: NonNullable<Config["watchdog"]>; rank?: boolean };

async function world(o: Opts = {}) {
  const dir = tempDir("devd-idle-nudge-");
  const machines: NonNullable<Config["machines"]> = {
    hq: { slots: 4 },
    w1: { slots: 1, ssh: { host: "h", user: "u", key: "/k" }, repos: { p: ["/w1/p"] } },
  };
  const config: Config = {
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { p: { repo: "/r/p", connection: "c" } },
    tick: { auto_spawn: true },
    watchdog: { idle_minutes: 10, ...o.watchdog },
    ...(o.rank === false ? {} : { rank: { keys: ["started", "priority"] } }),
    machines,
    maxEngineers: 9,
  };
  const clock = new FakeClock(T0);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new FakeTracker([
    { id: "s-back", name: "Backlog", type: "backlog" },
    { id: "s-todo", name: "Todo", type: "unstarted" },
    { id: "s-progress", name: "In Progress", type: "started" },
    { id: "s-review", name: "In Review", type: "started" },
    { id: "s-done", name: "Done", type: "completed" },
  ]);
  fake.put(IDLE, "In Progress", "idle card", "", { priority: 0, createdAt: 10 });
  fake.put(READY, "Todo", "ready card", VALID_CARD_TEXT, { priority: 1, createdAt: 1 });
  for (const id of [IDLE, READY]) {
    specPass(store, id, VALID_CARD_TEXT, id);
    store.saveCardText({
      card_id: id,
      connection: "c",
      title: id,
      description: VALID_CARD_TEXT,
      saved_at: 1,
    });
  }
  const runner = new QuietRunner();
  const life: LifecycleDeps = {
    store,
    clock,
    runner: addLiveTl(store, ["p"], clock.now()),
    runnerFor: () => runner,
    machines,
    maxEngineers: 9,
    lockDir: join(dir, "locks"),
    rolesDir: tempDir(),
    git: async () => ok({ exitCode: 0, stdout: "head\n", stderr: "" }),
  };
  const spawned: string[] = [];
  let n = 0;
  const session = (card: string, id: string, extra: object = {}) =>
    insertOpen(store, {
      session_id: id,
      name: `eng:${card}`,
      role: "engineer",
      card_id: card,
      project: "p",
      machine: "w1",
      runtime: "fake",
      handle: id,
      cwd: tempDir(),
      status: "running",
      started_at: clock.now(),
      ...extra,
    });
  const ENG = "00000000-0000-4000-8000-0000000000a1";
  session(IDLE, ENG);
  runner.status_.set(ENG, "running");
  const none = async () => ({ exitCode: 0, stdout: "", stderr: "" });
  const ctx: TickCtx = {
    config,
    tracker: fakeFactory({ c: fake }).factory,
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: { HOME: dir, K: "key" },
    seams: {
      scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
      raiseCap: none,
      spawn: async (argv: readonly string[]) => {
        spawned.push(String(argv[3]));
        session(
          String(argv[3]),
          `00000000-0000-4000-8000-0000000001${String(++n).padStart(2, "0")}`,
        );
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      worker: {
        live: async () =>
          ok({
            result: "ok",
            sessions: [],
            foreign: [],
            load1: 0,
            cores: 1,
            box: { n: 0, cap: 9 },
          }),
        stopUnit: async () => ok({ result: "stopped", session_id: "s" }),
      },
    },
    escalation: { to: [], afterTicks: 1 },
    tell: none,
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  ctx.boxCounts = new Map();
  /** Advances the clock by `sec` seconds and runs one pass. */
  const tick = async (sec: number) => {
    clock.advance(sec * 1000);
    ctx.boxCounts = new Map();
    await produceRules("p", ctx);
  };
  const kinds = (...k: string[]) => store.eventsOfKind(...k);
  return { store, ctx, fake, runner, clock, tick, kinds, spawned, ENG, session };
}

type World = Awaited<ReturnType<typeof world>>;

/** One full idle cycle of the card's running Engineer: the nudge, then the stop. */
async function idleOut(w: World, nudgeAfter = 11 * 60, stopAfter = 5 * 60) {
  await w.tick(nudgeAfter);
  await w.tick(stopAfter);
}

const ASKS = (w: World) => w.store.eventsOfKind("tick.idle-loop-ask");

describe("the idle nudge", () => {
  test("C1: one nudge at the idle limit, no stop, and no second nudge", async () => {
    const w = await world();
    await w.tick(10 * 60);
    const nudged = w.kinds("tick.idle-nudged");
    expect(nudged).toHaveLength(1);
    expect(nudged[0]?.data).toMatchObject({ session: w.ENG, card: IDLE });
    expect(w.kinds("session.stop-reason")).toHaveLength(0);
    expect(w.store.getSession(w.ENG)?.status).toBe("running");
    const msgs = w.store.pendingMessages([`eng:${IDLE}`]);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]?.text).toContain("devd waiting");
    await w.tick(60);
    expect(w.kinds("tick.idle-nudged")).toHaveLength(1);
    expect(w.store.pendingMessages([`eng:${IDLE}`])).toHaveLength(1);
  });

  test("C2: the stop comes after the nudge window and not before", async () => {
    const w = await world({ rank: false });
    await w.tick(10 * 60);
    await w.tick(4 * 60 + 59);
    expect(w.store.getSession(w.ENG)?.status).toBe("running");
    await w.tick(1);
    expect(w.store.getSession(w.ENG)?.status).toBe("gone");
    const stops = w.kinds("session.stop-reason");
    expect(stops).toHaveLength(1);
    expect(stops[0]?.data.reason).toBe("idle 10 minutes");
    expect(w.store.getSession(w.ENG)?.exit_reason).toBe("idle");
    expect(w.store.getSession(w.ENG)?.stop_actor ?? null).toBeNull();
  });

  test("C2: watchdog.nudge_minutes sets the window", async () => {
    const w = await world({ rank: false, watchdog: { nudge_minutes: 2 } });
    await w.tick(10 * 60);
    await w.tick(119);
    expect(w.store.getSession(w.ENG)?.status).toBe("running");
    await w.tick(1);
    expect(w.store.getSession(w.ENG)?.status).toBe("gone");
  });

  test("C2: a pane change after the nudge ends the window", async () => {
    const w = await world();
    await w.tick(10 * 60);
    await w.tick(4 * 60);
    w.runner.text = "working";
    await w.tick(2 * 60);
    expect(w.store.getSession(w.ENG)?.status).toBe("running");
    expect(w.kinds("session.stop-reason")).toHaveLength(0);
  });

  test("C2: progress ends the window for good: the next quiet spell gets a new nudge, not a stop", async () => {
    const w = await world();
    await w.tick(10 * 60);
    await w.tick(4 * 60);
    w.runner.text = "working";
    await w.tick(60);
    expect(w.kinds("tick.idle-nudged")).toHaveLength(1);
    await w.tick(10 * 60);
    expect(w.kinds("session.stop-reason")).toHaveLength(0);
    expect(w.store.getSession(w.ENG)?.status).toBe("running");
    expect(w.kinds("tick.idle-nudged")).toHaveLength(2);
  });

  test("C2: another pending message ends the window; acking it later does not bring it back", async () => {
    const w = await world();
    await w.tick(10 * 60);
    const other = w.store.addDevdMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: `eng:${IDLE}`,
      text: "news",
    });
    await w.tick(60);
    w.store.ackMessages([other], [`eng:${IDLE}`]);
    await w.tick(6 * 60);
    expect(w.kinds("tick.idle-nudge-cancelled")).toHaveLength(1);
    expect(w.kinds("session.stop-reason")).toHaveLength(0);
    expect(w.store.getSession(w.ENG)?.status).toBe("running");
  });

  test("C2: a devd waiting call ends the window", async () => {
    const w = await world();
    await w.tick(10 * 60);
    w.store.setWait(w.ENG, "a build", 30);
    await w.tick(6 * 60);
    expect(w.store.getSession(w.ENG)?.status).toBe("running");
    expect(w.kinds("session.stop-reason")).toHaveLength(0);
  });

  test("idle_minutes 0 turns the nudge and the stop off", async () => {
    const w = await world({ watchdog: { idle_minutes: 0, minutes: 0 } });
    await w.tick(60 * 60);
    expect(w.kinds("tick.idle-nudged")).toHaveLength(0);
    expect(w.store.getSession(w.ENG)?.status).toBe("running");
  });

  test("an open ask holds the Engineer: no nudge and no stop", async () => {
    const w = await world();
    w.store.addDevdMessage({
      kind: "session-ask",
      type: "ask",
      from: `eng:${IDLE}`,
      to: "tl:p",
      text: "which file?",
    });
    await idleOut(w);
    expect(w.kinds("tick.idle-nudged")).toHaveLength(0);
    expect(w.kinds("session.stop-reason")).toHaveLength(0);
  });
});

describe("the card after an idle stop", () => {
  test("C3: the card stays In Progress", async () => {
    const w = await world({ rank: false });
    await idleOut(w);
    expect(w.store.getSession(w.ENG)?.status).toBe("gone");
    expect(w.fake.cards.get(IDLE)?.state.name).toBe("In Progress");
    expect(w.kinds("card.moved")).toHaveLength(0);
    const src = await Bun.file("src/tick/early-stop.ts").text();
    expect(src).not.toContain("returnToReady");
  });

  test("C4: the started rank resumes the idle card before a higher priority ready card", async () => {
    const w = await world();
    await idleOut(w);
    expect(w.kinds("session.stop-reason")).toHaveLength(1);
    const picks = w.kinds("tick.pick");
    expect(picks.at(-1)?.data).toMatchObject({ card: IDLE, outcome: "resume" });
    expect(w.spawned).toEqual([]);
    expect(w.runner.resumes).toContain(w.ENG);
    expect(w.store.getSession(w.ENG)?.status).toBe("running");
    expect(w.runner.firstMessages.at(-1)).toStartWith("devd tick: this card won the pickup order");
  });

  test("C4: the card is not returned to Todo 31 minutes after an idle stop", async () => {
    const w = await world({ rank: false });
    await idleOut(w);
    await w.tick(31 * 60);
    expect(w.fake.cards.get(IDLE)?.state.name).toBe("In Progress");
    expect(w.kinds("card.moved")).toHaveLength(0);
  });
});

describe("the repeat limit", () => {
  /** Idles out the card's newest session, then lets the tick resume it. */
  async function cycle(w: World) {
    await idleOut(w);
    await w.tick(60);
  }

  test("C5: two idle stops resume and ask nobody; the third parks and asks once", async () => {
    const w = await world();
    await cycle(w);
    await cycle(w);
    expect(w.kinds("session.stop-reason")).toHaveLength(2);
    expect(ASKS(w)).toHaveLength(0);
    expect(w.runner.resumes).toHaveLength(2);
    await idleOut(w);
    expect(w.kinds("session.stop-reason")).toHaveLength(3);
    expect(ASKS(w)).toHaveLength(1);
    const parks = w.kinds("card.parked");
    expect(parks).toHaveLength(1);
    expect(parks[0]?.data).toMatchObject({ card: IDLE, cause: "idle-loop" });
    const resumes = w.runner.resumes.length;
    await w.tick(60);
    await w.tick(60);
    expect(ASKS(w)).toHaveLength(1);
    expect(w.runner.resumes).toHaveLength(resumes);
  });

  test("C5: a card.done between stops resets the count", async () => {
    const w = await world();
    await cycle(w);
    await cycle(w);
    w.store.appendEvent("card.done", { card: IDLE, session: w.ENG });
    await cycle(w);
    await idleOut(w);
    expect(w.kinds("session.stop-reason")).toHaveLength(4);
    expect(ASKS(w)).toHaveLength(0);
    expect(w.kinds("card.parked")).toHaveLength(0);
  });

  test("C5: watchdog.idle_repeat_limit 2 asks at the second stop", async () => {
    const w = await world({ watchdog: { idle_repeat_limit: 2 } });
    await cycle(w);
    await idleOut(w);
    expect(ASKS(w)).toHaveLength(1);
    expect(w.kinds("card.parked")).toHaveLength(1);
  });
});
