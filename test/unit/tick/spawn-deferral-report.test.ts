/** A spawn refusal that repeats for more than 30 minutes is told to the TL once per episode. */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { TickCallError } from "../../../src/tick/calls.ts";
import { fillSlots, type SlotCtx } from "../../../src/tick/finish.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const MIN = 60_000;
const A = "devd spawn: refused automatic-fill: admission deferred: admission deadline expired";
const B = "devd spawn: refused automatic-fill: admission deferred: another cause";

function world() {
  const dir = tempDir();
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "key\n");
  const config: Config = {
    linear: { key_file: keyFile },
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
    machines: {
      hq: { slots: 4 },
      w1: { slots: 9, ssh: { host: "h", user: "u", key: "/k" }, repos: { p: ["/w1/p"] } },
    },
  };
  const clock = new FakeClock(START);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new FakeTracker([
    { id: "s-todo", name: "Todo" },
    { id: "s-progress", name: "In Progress" },
    { id: "s-review", name: "In Review" },
    { id: "s-done", name: "Done", type: "completed" },
  ]);
  fake.put("A-1", "Todo", "card A-1");
  store.addSpecReview({
    card_id: "A-1",
    round: 1,
    verdict: "PASS",
    reply: "",
    draft_sha256: "0".repeat(64),
    draft: null,
  });
  seedSpecState(store, "A-1", "PASS");
  const state = { thrown: false, stderr: A, exitCode: 1, sendOk: true, spawns: 0, sends: 0 };
  const told: string[] = [];
  const ctx: SlotCtx = {
    config,
    env: { HOME: dir, K: "key" },
    tracker: fakeFactory({ c: fake }).factory,
    store,
    life: { clock, runner: addLiveTl(store, ["p"], clock.now()) },
    boxCounts: new Map(),
    unlocked: <T>(body: () => Promise<T>) => body(),
    lockLost: null,
    failed: false,
    tally: newTally(),
    seams: {
      worker: {
        live: async () =>
          ok({
            result: "ok",
            sessions: [],
            foreign: [],
            load1: 0,
            cores: 1,
            box: { n: 1, cap: 9 },
          }),
        stopUnit: async () => ok({ result: "stopped", session_id: "s" }),
      },
      spawn: async () => {
        state.spawns++;
        if (state.thrown) throw new TickCallError(A, true);
        return { exitCode: state.exitCode, stdout: "", stderr: `${state.stderr}\n` };
      },
    },
    tell: async (argv) => {
      state.sends++;
      if (!state.sendOk) return { exitCode: 1, stdout: "", stderr: "no" };
      told.push(String(argv[2]));
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };
  /** Runs one pass at `minute` after START. */
  const at = async (minute: number) => {
    clock.advance(START + minute * MIN - clock.now());
    ctx.boxCounts = new Map();
    ctx.failed = false;
    await fillSlots(ctx, "p");
  };
  return { store, state, told, ctx, at, clock };
}

/** The report of a long deferral is the open blocker of the card, with no message. */
const reports = (w: ReturnType<typeof world>) =>
  w.store
    .listBlockers()
    .filter((b) => b.cause.includes("deferral-spawn"))
    .map((b) => b.detail);

describe("spawn deferral report", () => {
  test("one blocker after 30 minutes, with the count, no message and no error", async () => {
    const w = world();
    for (const m of [0, 10, 20, 30]) await w.at(m);
    expect(reports(w)).toHaveLength(0);
    await w.at(31);
    expect(reports(w)).toHaveLength(1);
    const text = reports(w)[0] ?? "";
    expect(text).toContain("A-1");
    expect(text).toContain("stage spawn");
    expect(text).toContain(A);
    expect(text).toContain(new Date(START).toISOString());
    expect(text).toContain("5 deferrals");
    await w.at(45);
    await w.at(70);
    expect(reports(w)).toHaveLength(1);
    expect(w.told).toEqual([]);
    expect(w.store.eventsOfKind("tick.deferral")).toHaveLength(7);
    expect(w.store.eventsOfKind("tick.error")).toHaveLength(0);
    expect(w.ctx.failed).toBe(false);
    w.store.close();
  });

  test("a success ends the episode", async () => {
    const w = world();
    for (const m of [0, 1, 32]) await w.at(m);
    expect(reports(w)).toHaveLength(1);
    expect(reports(w)[0]).toContain("3 deferrals");
    // The start at minute 35 ends the episode: it writes a `tick.act`, as a real start does.
    w.clock.advance(3 * MIN);
    w.store.appendEvent("tick.act", {
      key: "resume:A-1:1",
      card: "A-1",
      session: null,
      action: "resume",
    });
    for (const m of [40, 41, 72]) await w.at(m);
    // Each episode is its own cause: the second one opens its own blocker.
    expect(reports(w)).toHaveLength(2);
    expect(reports(w)[1]).toContain(new Date(START + 40 * MIN).toISOString());
    expect(reports(w)[1]).toContain("3 deferrals");
    w.store.close();
  });

  test("a different text starts a fresh clock", async () => {
    const w = world();
    await w.at(0);
    await w.at(31);
    expect(reports(w)).toHaveLength(1);
    expect(reports(w)[0]).toContain("2 deferrals");
    w.state.stderr = B;
    await w.at(35);
    w.state.stderr = A;
    await w.at(40);
    await w.at(60);
    expect(reports(w)).toHaveLength(1);
    await w.at(71);
    expect(reports(w)).toHaveLength(2);
    expect(reports(w)[1]).toContain(new Date(START + 40 * MIN).toISOString());
    expect(reports(w)[1]).toContain("3 deferrals");
    w.store.close();
  });

  test("a tell that is down changes nothing: the blocker opens once and no send is tried", async () => {
    const w = world();
    w.state.sendOk = false;
    await w.at(0);
    await w.at(31);
    expect(w.state.sends).toBe(0);
    expect(w.ctx.failed).toBe(false);
    expect(w.ctx.tally.errors).toBe(0);
    expect(w.store.eventsOfKind("tick.error")).toHaveLength(0);
    await w.at(32);
    expect(reports(w)).toHaveLength(1);
    expect(reports(w)[0]).toContain("2 deferrals");
    w.store.close();
  });

  test("a refusal that differs only in its wait in ms is the same text", async () => {
    const w = world();
    w.state.stderr =
      "devd spawn: refused automatic-fill: admission deferred: lock x is held; gave up after 5000 ms";
    await w.at(0);
    w.state.stderr =
      "devd spawn: refused automatic-fill: admission deferred: lock x is held; gave up after 5001 ms";
    await w.at(31);
    expect(reports(w)).toHaveLength(1);
    expect(reports(w)[0]).toContain("2 deferrals");
    w.store.close();
  });

  test("a spawn that the pass budget defers is reported like a refusal", async () => {
    const w = world();
    w.state.thrown = true;
    await w.at(0);
    await w.at(31);
    expect(reports(w)).toHaveLength(1);
    expect(reports(w)[0]).toContain("2 deferrals");
    expect(w.store.eventsOfKind("tick.error")).toHaveLength(0);
    w.store.close();
  });

  test("a deferral under 30 minutes sends nothing", async () => {
    const w = world();
    await w.at(0);
    await w.at(20);
    w.state.exitCode = 0;
    await w.at(25);
    expect(reports(w)).toHaveLength(0);
    expect(w.state.spawns).toBe(3);
    w.store.close();
  });
});
