/** A session start of the tick runs in its own unit: the end of the pass never cuts it. */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { reconcileRemoteStart } from "../../../src/sessions/spawn.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { fillSlots, type SlotCtx } from "../../../src/tick/finish.ts";
import { newTally } from "../../../src/tick/pass.ts";
import type { TickSeams } from "../../../src/tick/types.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Loaded at run time, so a base without the new module fails by assertion, not at import.
const own = await import("../../../src/tick/start-unit.ts").catch(() => null);

const START = 1_800_000_000_000;
const CARD = "A-1";
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const unused = async () => {
  throw new Error("unused");
};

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
  const env = { HOME: dir, DEVD_HOME: dir, K: "key" };
  const clock = new FakeClock(START);
  const store = (() => {
    const opened = Store.open(join(dir, "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    return opened.value;
  })();
  const fake = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: fake });
  const runner = new StubRunner();
  runner.probeLive = async () => ok(true);
  store.insertSession({
    session_id: "tl-p",
    name: "tl:p",
    role: "tl",
    card_id: null,
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "tl-p",
    cwd: "/unused",
    status: "running",
    started_at: START,
    secret_hash: "a".repeat(64),
  });
  fake.put(CARD, "Todo", `card ${CARD}`);
  store.addSpecReview({
    card_id: CARD,
    round: 1,
    verdict: "PASS",
    reply: "",
    draft_sha256: "0".repeat(64),
    draft: null,
  });
  seedSpecState(store, CARD, "PASS");

  const launched: string[] = [];
  const inline: string[] = [];
  let unitState: "live" | "dead" = "live";
  let answer: number | null = null;
  let launchOk = true;
  const seams: TickSeams = {
    worker: { live: unused, stopUnit: unused },
    scan: unused,
    raiseCap: unused,
    spawn: async (argv) => {
      inline.push(argv.join(" "));
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    startUnits: {
      units: {
        platform: "linux",
        launch: (r) => {
          if (!launchOk) return false;
          launched.push(r.unit);
          if (answer !== null && own !== null)
            own.writeStartResult(own.startDir(env, r.unit), { exitCode: answer });
          return true;
        },
        active: () => unitState,
      },
      env,
      exe: ["devd"],
    },
  };
  /** One pass with `leftMs` of budget left; the clock moves one minute after it. */
  const pass = async (leftMs = 1_000): Promise<void> => {
    const calls = new TickCalls(clock, { budgetMs: leftMs });
    const ctx: SlotCtx = {
      config,
      env,
      tracker: factory,
      store,
      life: { clock, runner },
      calls,
      unlocked: <T>(body: () => Promise<T>) => body(),
      lockLost: null,
      failed: false,
      tally: newTally(),
      seams: calls.seams(seams),
      tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    };
    await fillSlots(ctx, "p");
    clock.advance(60_000);
  };
  const unit = own?.startUnitName(env, {
    role: "engineer",
    verifier: false,
    id: CARD,
    project: "p",
    card: CARD,
  });
  const report = (exitCode: number, stderr = ""): void => {
    if (own === null || unit === undefined) throw new Error("no start unit module");
    own.writeStartResult(own.startDir(env, unit), { exitCode, stderr });
  };
  /** What the start leaves in the store at once: a session row with the handle `pending`. */
  const pendingRow = () =>
    store.insertSession({
      session_id: "00000000-0000-4000-8000-000000000001",
      name: `eng:${CARD}`,
      role: "engineer",
      card_id: CARD,
      project: "p",
      machine: "w1",
      runtime: "remote",
      handle: "pending",
      cwd: "/w1",
      status: "running",
      started_at: clock.now(),
    });
  const launches = () => store.eventsOfKind("tick.launch");
  const errors = () => store.eventsOfKind("tick.error").filter((e) => e.data.stage === "spawn");
  const spawnBlockers = () =>
    store.listBlockers({ all: true }).filter((b) => b.cause === "card-failed.spawn");
  return {
    store,
    clock,
    env,
    launched,
    inline,
    pass,
    report,
    pendingRow,
    launches,
    errors,
    spawnBlockers,
    answerOnLaunch: (code: number) => {
      answer = code;
    },
    launchFails: () => {
      launchOk = false;
    },
    dead: () => {
      unitState = "dead";
    },
    config,
  };
}

describe("a start of the tick does not depend on the time left in the pass", () => {
  test("with 1 s left the start is launched once and ends as a deferral, not a failure", async () => {
    const w = world();
    await w.pass(1_000);
    expect(w.launched).toHaveLength(1);
    expect(w.launched[0]).toContain(CARD);
    expect(w.inline).toEqual([]);
    expect(w.errors()).toHaveLength(0);
    expect(w.spawnBlockers()).toHaveLength(0);
    expect(w.launches().filter((e) => e.data.ok === false)).toHaveLength(0);
  });

  test("two devd homes never share a unit name", () => {
    const key = { role: "engineer", verifier: false, id: CARD, project: "p", card: CARD };
    const a = own?.startUnitName({ DEVD_HOME: "/h/a" }, key);
    const b = own?.startUnitName({ DEVD_HOME: "/h/b" }, key);
    expect(a).toContain(CARD);
    expect(a).not.toEqual(b);
  });

  test("a live unit is never started twice for the same card", async () => {
    const w = world();
    await w.pass(1_000);
    await w.pass(1_000);
    await w.pass(1_000);
    expect(w.launched).toHaveLength(1);
    expect(w.spawnBlockers()).toHaveLength(0);
  });

  test("with time left the pass waits for the result and records the start at once", async () => {
    const w = world();
    w.answerOnLaunch(0);
    await w.pass(30_000);
    expect(w.launched).toHaveLength(1);
    expect(w.store.eventsWithKey("tick.act", `spawn:${CARD}`)).toHaveLength(1);
    expect(w.launches().filter((e) => e.data.ok === true)).toHaveLength(1);
    expect(w.errors()).toHaveLength(0);
  });
});

describe("the next pass collects the result of a start unit", () => {
  test("exit 0 records the start as a start that worked", async () => {
    const w = world();
    await w.pass();
    expect(w.launched).toHaveLength(1);
    w.pendingRow();
    w.report(0);
    await w.pass();
    expect(w.store.eventsWithKey("tick.act", `spawn:${CARD}`)).toHaveLength(1);
    expect(w.launches().filter((e) => e.data.ok === true)).toHaveLength(1);
    expect(w.launches().filter((e) => e.data.ok === false)).toHaveLength(0);
    expect(w.errors()).toHaveLength(0);
    expect(w.launched).toHaveLength(1);
  });

  test("exit 1 opens one blocker, and a second pass adds none", async () => {
    const w = world();
    await w.pass();
    expect(w.launched).toHaveLength(1);
    w.report(1, "devd spawn: boom\n");
    await w.pass();
    expect(w.spawnBlockers()).toHaveLength(1);
    expect(w.launches().filter((e) => e.data.ok === false)).toHaveLength(1);
    await w.pass();
    expect(w.spawnBlockers()).toHaveLength(1);
  });

  test("a result is read however late the next pass comes", async () => {
    const w = world();
    await w.pass();
    expect(w.launched).toHaveLength(1);
    w.report(0);
    w.clock.advance(3 * 60 * 60_000);
    await w.pass();
    expect(w.store.eventsWithKey("tick.act", `spawn:${CARD}`)).toHaveLength(1);
    expect(w.launched).toHaveLength(1);
  });

  test("a unit that was killed long ago is a failed start, not a lost one", async () => {
    const w = world();
    await w.pass();
    expect(w.launched).toHaveLength(1);
    w.dead();
    w.clock.advance(30 * 60_000);
    await w.pass();
    const attempts = w.store.eventsOfKind("tick.start-attempt").filter((e) => e.data.ok === false);
    expect(attempts).toHaveLength(1);
  });

  test("a unit that cannot be launched is a failed start, never a start in the pass", async () => {
    const w = world();
    w.launchFails();
    await w.pass(30_000);
    expect(w.inline).toEqual([]);
    expect(w.launched).toHaveLength(0);
    expect(w.launches().filter((e) => e.data.ok === false)).toHaveLength(1);
  });

  test("a unit that ended with no result is a failed start that names it; the card starts again", async () => {
    const w = world();
    await w.pass();
    expect(w.launched).toHaveLength(1);
    w.pendingRow();
    w.dead();
    await w.pass();
    const attempts = w.store.eventsOfKind("tick.start-attempt").filter((e) => e.data.ok === false);
    expect(attempts).toHaveLength(1);
    expect(String(attempts[0]?.data.cause)).toContain(w.launched[0] ?? "no unit");
    expect(w.launches().filter((e) => e.data.ok === false)).toHaveLength(1);
    // The existing receipt check retires the pending row, as the worker holds no start.
    const row = w.store.listSessions().find((r) => r.handle === "pending");
    if (row === undefined) throw new Error("no pending row");
    await reconcileRemoteStart(
      row,
      { store: w.store, clock: w.clock, lockDir: join(w.env.HOME, "locks") },
      async (_machine, req) =>
        ok({ result: "retired", session_id: req.attempt, name: `eng:${CARD}` }),
    );
    expect(w.store.getSession(row.session_id)?.status).not.toBe("running");
    // The following pass starts the card again, in a new unit.
    await w.pass();
    expect(w.launched).toHaveLength(2);
  });
});
