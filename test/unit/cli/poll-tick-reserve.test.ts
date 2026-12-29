import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import * as pollCommand from "../../../src/cli/poll.ts";
import { main } from "../../../src/cli/router.ts";
import * as sessionCommands from "../../../src/cli/sessions.ts";
import type { PassResult } from "../../../src/cli/tick.ts";
import * as tick from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import * as sweeper from "../../../src/machines/sweep.ts";
import * as ownerPush from "../../../src/poll/owner-push.ts";
import * as ownerReply from "../../../src/poll/owner-reply.ts";
import * as polling from "../../../src/poll/poll.ts";
import * as reminders from "../../../src/poll/spec-cap-reminders.ts";
import * as timer from "../../../src/poll/timer.ts";
import * as lifecycle from "../../../src/sessions/lifecycle.ts";
import { TICK_PASS_BUDGET_MS } from "../../../src/tick/calls.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const T = 100 * 24 * 60 * 60_000;
const SEC = 1000;
const RESERVE_MS = 60 * SEC;
const RAN: PassResult = { kind: "ran", failed: false };

afterEach(() => {
  mock.restore();
});

const CONFIG: Config = {
  claude_model: "m",
  machines: {},
  connections: {
    c1: {
      kind: "linear",
      workspace: "w",
      team: "A",
      api_key_env: "KEY_C1",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { p1: { repo: "/r/o/one", connection: "c1" } },
};

const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done" },
];

function setup() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(CONFIG));
  const dbPath = join(home, ".devd", "devd.db");
  const open = () => {
    const r = Store.open(dbPath, new FakeClock(T));
    if (!r.ok) throw new Error(r.error.kind);
    return r.value;
  };
  const seed = open();
  // A pending message the poll must leave durable.
  seed.addMessage({
    kind: "owner-line",
    type: "message",
    from: "owner",
    to: "tl:p1",
    text: "pending work",
  });
  seed.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "eng:A-1",
    to: "tl:p1",
    text: "pending question",
  });
  // The newest record of a session must survive pruning, even when it is old and gone.
  seed.insertSession({
    session_id: "protected",
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "hq",
    runtime: "claude",
    handle: "protected",
    cwd: "/nonexistent",
    status: "gone",
    started_at: 1,
  });
  seed.close();
  const clock = new FakeClock(T);
  const tracker = new FakeTracker(STATES);
  tracker.put("A-1", "In Progress");
  const { factory } = fakeFactory({ c1: tracker });
  let err = "";
  const deps: CliDeps = {
    clock,
    env: { HOME: home, KEY_C1: "k" },
    cwd: "/nonexistent",
    out: () => {},
    err: (t) => {
      err += t;
    },
    which: (c) => (c === "claude" ? "/bin/claude" : null),
    probe: fakeProbe(),
    tracker: factory,
    reviewer: () => {
      throw new Error("a poll never reaches a reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => new StubRunner(),
    git: gitRunner,
    codeHost: () => {
      throw new Error("a poll never ships");
    },
    readStdin: async () => "",
  };
  const read = <R>(f: (s: Store) => R): R => {
    const s = open();
    try {
      return f(s);
    } finally {
      s.close();
    }
  };
  const events = (kind: string) => read((s) => s.eventsOfKind(kind));
  const deferred = () =>
    events("poll.deferred").map((e) => z.object({ stage: z.string() }).parse(e.data).stage);
  return { deps, clock, tracker, events, deferred, read, open, err: () => err };
}

const flush = () => new Promise<void>((r) => setImmediate(r));
const never = () => new Promise<never>(() => {});

/** Runs the poll command, moving the fake clock in 5 s steps until it returns. */
async function runPoll(t: ReturnType<typeof setup>) {
  // On a base without the new exports this fails by assertion, not by a load error.
  expect(pollCommand.TICK_RESERVE_MS).toBe(RESERVE_MS);
  expect(timer.START_TIMEOUT_S).toBe(180);
  const startedAt = t.clock.now();
  const done: { code?: number } = {};
  const run = main(["poll"], t.deps).then((c) => {
    done.code = c;
  });
  for (let i = 0; i < 80 && done.code === undefined; i++) {
    await flush();
    await flush();
    if (done.code !== undefined) break;
    t.clock.advance(5 * SEC);
  }
  expect(t.clock.now() - startedAt).toBeLessThan(timer.START_TIMEOUT_S * SEC);
  await run;
  return { code: done.code, elapsed: t.clock.now() - startedAt };
}

/**
 * The real tick pass over a seeded idle TL session. It records what the pass had left and what
 * the typing seam received.
 */
function realTick(t: ReturnType<typeof setup>, machine = "hq") {
  const seen: { left: number[]; typed: string[] } = { left: [], typed: [] };
  const seed = t.open();
  seed.insertSession({
    session_id: "tl-session",
    name: "tl:p1",
    role: "tl",
    card_id: null,
    project: "p1",
    machine,
    runtime: "fake",
    handle: "tl-session",
    cwd: tempDir(),
    status: "running",
    started_at: T - 1000 * SEC,
  });
  seed.setIdleSince("tl-session", T);
  seed.close();
  const runner = new StubRunner();
  runner.status_.set("tl-session", "running");
  runner.activity = async () => ok({ quiet_s: 0, tool_running: false });
  // On a machine other than HQ the status read answers and the usage read never does.
  if (machine !== "hq") runner.usage = never;
  const actualRefresh = lifecycle.refreshSessions;
  if (machine !== "hq")
    spyOn(lifecycle, "refreshSessions").mockImplementation((life, ...rest) =>
      actualRefresh({ ...life, runnerFor: () => runner }, ...rest),
    );
  const actual = tick.tickPass;
  spyOn(tick, "tickPass").mockImplementation(async (d, c, life, run, calls) => {
    seen.left.push(calls?.remainingMs() ?? -1);
    const wired = {
      ...life,
      runner,
      runnerFor: () => runner,
      waitsDir: join(tempDir(), "waits"),
      typeInto: async (_row: unknown, text: string) => {
        seen.typed.push(text);
        return null;
      },
    };
    return actual(d, c, wired, run, calls);
  });
  return seen;
}

describe("devd poll keeps time for the tick stage", () => {
  test("a stage before the tick that never answers is cut off at the budget minus the reserve", async () => {
    const t = setup();
    spyOn(polling, "pollOnce").mockImplementation(never);
    realTick(t);
    const r = await runPoll(t);
    expect(r.code).toBe(1);
    expect(t.deferred()[0]).toBe("pollOnce");
    expect(t.deferred().filter((s) => s === "pollOnce")).toHaveLength(1);
    expect(t.read((s) => s.eventsOfKind("poll.deferred").length)).toBeGreaterThan(0);
    // The cut-off stage ran until 150 s minus 60 s on the fake clock.
    const cut = t.read((s) => s.eventsOfKind("poll.deferred"))[0];
    expect(cut?.at).toBeGreaterThanOrEqual(T + TICK_PASS_BUDGET_MS - RESERVE_MS);
    expect(cut?.at).toBeLessThan(T + TICK_PASS_BUDGET_MS - RESERVE_MS + 10 * SEC);
  });

  test("after the cut-off the tick stage has 60 s and delivers a pending message", async () => {
    const t = setup();
    spyOn(polling, "pollOnce").mockImplementation(never);
    const seen = realTick(t);
    await runPoll(t);
    expect(seen.left).toHaveLength(1);
    expect(seen.left[0]).toBeGreaterThanOrEqual(RESERVE_MS);
    // The delivery call received the oldest pending message, and the store marks it delivered.
    const first = t.read((s) => s.pendingMessages(["tl:p1"])[0]);
    // The first seeded message is the owner's "pending work"; the order is not taken from delivery.
    expect(first).toMatchObject({ text: "pending work", from_addr: "owner" });
    const oldest = first?.id;
    expect(oldest).toBeDefined();
    // The pointer names every pending message of the target; the oldest is first.
    const all = t.read((s) => s.pendingMessages(["tl:p1"]).map((m) => m.id));
    expect(all[0]).toBe(oldest);
    expect(seen.typed).toEqual([
      `devd: new messages ${all.join(", ")} from owner, eng:A-1; run devd inbox`,
    ]);
    expect(t.events("message.pointer-pushed").some((e) => e.data.message === oldest)).toBe(true);
  });

  test("a stage deferred in one poll runs in the next poll with no new deferral", async () => {
    const t = setup();
    let first = true;
    const actual = polling.pollOnce;
    const spy = spyOn(polling, "pollOnce").mockImplementation((...args) => {
      if (first) {
        first = false;
        return never();
      }
      return actual(...args);
    });
    const seen = realTick(t);
    await runPoll(t);
    expect(seen.left[0]).toBeGreaterThanOrEqual(RESERVE_MS);
    const before = t.deferred().length;
    expect(t.deferred()).toContain("pollOnce");
    await runPoll(t);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(t.deferred()).toHaveLength(before);
  });

  test("every stage and the tick hang: the command ends before the service limit", async () => {
    const t = setup();
    // Each stage before the tick hangs if it is invoked; the tick hangs too.
    const hung = [
      spyOn(sessionCommands, "projectStages").mockImplementation(never),
      spyOn(polling, "pollOnce").mockImplementation(never),
      spyOn(lifecycle, "refreshSessions").mockImplementation(never),
      spyOn(ownerPush, "pushOwnerMessages").mockImplementation(never),
      spyOn(ownerReply, "readOwnerReplies").mockImplementation(never),
      spyOn(sweeper, "sweepMachines").mockImplementation(never),
    ];
    spyOn(tick, "tickPass").mockImplementation(never);
    const r = await runPoll(t);
    expect(r.elapsed).toBeLessThanOrEqual(TICK_PASS_BUDGET_MS + 5 * SEC);
    expect(r.elapsed).toBeLessThan(timer.START_TIMEOUT_S * 1000);
    expect(t.deferred()).toEqual([
      "projectStages",
      "spec cap reminders",
      "pollOnce",
      "checkSessions",
      "owner push",
      "owner reply",
      "disk check",
      "sweep",
      "tick",
      "login check",
      "session prune",
      "gate check",
      "retro solve",
      "worktree sweep",
    ]);
    // The first stage takes the time before the reserve; the rest find none and do not start.
    expect(hung[0]).toHaveBeenCalledTimes(1);
    for (const stage of hung.slice(1)) expect(stage).not.toHaveBeenCalled();
  });

  test("a usage read that hangs on a machine does not stop the delivery of its pending message", async () => {
    const t = setup();
    const seen = realTick(t, "m1");
    const r = await runPoll(t);
    expect(t.deferred()).not.toContain("checkSessions");
    expect(t.deferred()).not.toContain("tick");
    expect(r.code).toBe(0);
    const first = t.read((s) => s.pendingMessages(["tl:p1"])[0]);
    // The first seeded message is the owner's "pending work"; the order is not taken from delivery.
    expect(first).toMatchObject({ text: "pending work", from_addr: "owner" });
    const oldest = first?.id;
    // The pointer names every pending message of the target; the oldest is first.
    const all = t.read((s) => s.pendingMessages(["tl:p1"]).map((m) => m.id));
    expect(all[0]).toBe(oldest);
    expect(seen.typed).toEqual([
      `devd: new messages ${all.join(", ")} from owner, eng:A-1; run devd inbox`,
    ]);
    expect(t.events("message.pointer-pushed").some((e) => e.data.message === oldest)).toBe(true);
  });

  test("a fast pass runs every stage once and defers nothing", async () => {
    const t = setup();
    const stages = [
      spyOn(sessionCommands, "projectStages"),
      spyOn(reminders, "specCapReminders"),
      spyOn(polling, "pollOnce"),
      spyOn(lifecycle, "refreshSessions"),
    ];
    const ticks = spyOn(tick, "tickPass").mockImplementation(async () => RAN);
    const r = await runPoll(t);
    for (const stage of stages) expect(stage).toHaveBeenCalledTimes(1);
    expect(ticks).toHaveBeenCalledTimes(1);
    expect(r.code).toBe(0);
    expect(t.deferred()).toEqual([]);
  });
});
