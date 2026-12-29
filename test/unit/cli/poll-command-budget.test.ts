import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import * as sessionCommands from "../../../src/cli/sessions.ts";
import type { PassResult } from "../../../src/cli/tick.ts";
import * as tick from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import * as sweeper from "../../../src/machines/sweep.ts";
import * as gateCheck from "../../../src/poll/gate-drift.ts";
import * as loginCheck from "../../../src/poll/login-check.ts";
import * as ownerPush from "../../../src/poll/owner-push.ts";
import * as ownerReply from "../../../src/poll/owner-reply.ts";
import * as polling from "../../../src/poll/poll.ts";
import * as reminders from "../../../src/poll/spec-cap-reminders.ts";
import type { WorkerClient } from "../../../src/remote/worker.ts";
import * as workers from "../../../src/remote/worker.ts";
import * as lifecycle from "../../../src/sessions/lifecycle.ts";
import * as pruning from "../../../src/sessions/prune.ts";
import * as remoteRunner from "../../../src/sessions/remote-runner.ts";
import type { TrackerFactory } from "../../../src/trackers/tracker.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeProviders } from "../../helpers/fake-provider.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { pendingMoves, queueMove } from "../../helpers/stage-moves.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const T = 100 * 24 * 60 * 60_000;
const SEC = 1000;
/** The unchanged TimeoutStartSec of the poll service. */
const SERVICE_LIMIT_MS = 180 * SEC;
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

/** A tracker whose every request never answers. */
function hanging(real: TrackerFactory): TrackerFactory {
  return (name, connection, key) =>
    new Proxy(real(name, connection, key), {
      get: (target, prop) =>
        typeof Reflect.get(target, prop) === "function"
          ? () => new Promise<never>(() => {})
          : Reflect.get(target, prop),
    });
}

function setup(slowTracker = false, extra: Partial<Config> = {}) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ ...CONFIG, ...extra }));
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
    tracker: slowTracker ? hanging(factory) : factory,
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

/** Runs the poll command, moving the fake clock in 5 s steps until it returns. */
async function runPoll(t: ReturnType<typeof setup>, startedAt = t.clock.now()) {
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
  // Fail by a deadline assertion on the broken base instead of hanging the test runner.
  expect(t.clock.now() - startedAt).toBeLessThan(SERVICE_LIMIT_MS);
  await run;
  return { code: done.code, elapsed: t.clock.now() - startedAt };
}

describe("devd poll bounds the whole command", () => {
  test("initialization time reduces the remaining command budget", async () => {
    const t = setup(true);
    const open = Store.open;
    let first = true;
    spyOn(Store, "open").mockImplementation((...args) => {
      if (first) {
        first = false;
        t.clock.advance(140 * SEC);
      }
      return open(...args);
    });
    spyOn(tick, "tickPass").mockImplementation(async () => RAN);
    const started = t.clock.now();
    const r = await runPoll(t, started);
    expect(r.code).toBe(1);
    expect(r.elapsed).toBeLessThanOrEqual(155 * SEC);
    expect(t.deferred()).toContain("projectStages");
    expect(t.deferred()).toContain("tick");
  });

  test("a tracker that never answers: the command ends before the service limit and the later stages run", async () => {
    const t = setup(true);
    let ticks = 0;
    spyOn(tick, "tickPass").mockImplementation(async () => {
      ticks++;
      return RAN;
    });
    const r = await runPoll(t);
    expect(r.code).toBe(1);
    expect(r.elapsed).toBeLessThan(SERVICE_LIMIT_MS);
    expect(t.err()).toContain("tracker.");
    expect(ticks).toBe(1);
    expect(t.read((s) => s.unackedMessages().map((m) => m.text))).toEqual([
      "pending work",
      "pending question",
    ]);
    expect(t.read((s) => s.listSessions().some((row) => row.session_id === "protected"))).toBe(
      true,
    );
  });

  test("a tick that uses the budget: the stages after it are deferred, recorded and retried by the next poll", async () => {
    const t = setup();
    const first = spyOn(tick, "tickPass").mockImplementation(async (_deps, _config, life) => {
      queueMove(life.store, "c1", LinearId.parse("A-1"), "in_review");
      t.clock.advance(150 * SEC);
      return RAN;
    });
    const r = await runPoll(t);
    expect(r.code).toBe(1);
    expect(r.elapsed).toBeLessThan(SERVICE_LIMIT_MS);
    // The tick used the whole budget, so it is cut at its end too: its pass is not claimed done.
    expect(t.deferred()).toEqual([
      "tick",
      "login check",
      "session prune",
      "gate check",
      "retro solve",
      "worktree sweep",
    ]);
    expect(t.err()).toContain("deferred to the next poll");
    expect(t.events("sessions.prune-checked")).toHaveLength(0);
    expect(t.events("tick.error")).toHaveLength(0);
    expect(t.read((s) => s.unackedMessages().map((m) => m.text))).toEqual([
      "pending work",
      "pending question",
    ]);
    expect(t.read((s) => s.listSessions().some((row) => row.session_id === "protected"))).toBe(
      true,
    );
    first.mockRestore();

    // A later normal pass runs the deferred stages.
    expect(t.read(pendingMoves)).toHaveLength(1);
    const ticks = spyOn(tick, "tickPass").mockImplementation(async () => RAN);
    const again = await runPoll(t);
    expect(again.code).toBe(0);
    expect(t.read(pendingMoves)).toEqual([]);
    expect(t.tracker.cards.get("A-1")?.state.name).toBe("In Review");
    expect(t.events("card.moved")).toHaveLength(1);
    expect(t.read((s) => s.unackedMessages().map((m) => m.text))).toEqual([
      "pending work",
      "pending question",
    ]);
    expect(ticks).toHaveBeenCalledTimes(1);
    expect(t.deferred()).toHaveLength(6);
    expect(t.events("sessions.prune-checked")).toHaveLength(1);
    expect(t.read((s) => s.listSessions().some((row) => row.session_id === "protected"))).toBe(
      true,
    );
  });

  // Two machines hold the reads for 10 s. Thirty need 150 s without the total, more than the 95 s
  // tick budget, so the 30 s total ends them after six reads. In both cases no later stage is deferred.
  const fleets: [number, number][] = [
    [2, 2],
    [30, 6],
  ];
  for (const [count, expectedReads] of fleets) {
    test(`${count} machines whose reads never answer: the poll exits 0, every later stage runs and none is deferred`, async () => {
      const offline = {
        slots: 1,
        ssh: { host: "offline.invalid", user: "offline", key: "/offline" },
      };
      const names = Array.from({ length: count }, (_, n) => `m${n}`);
      const t = setup(false, {
        machines: Object.fromEntries(names.map((name) => [name, offline])),
      });
      spyOn(tick, "tickPass").mockImplementation(async () => RAN);
      const seed = t.open();
      for (const [n, machine] of names.entries()) {
        seed.insertSession({
          session_id: `slow${n}`,
          name: `eng:S-${n}`,
          role: "engineer",
          card_id: `S-${n}`,
          project: "p1",
          machine,
          runtime: "claude",
          handle: `slow${n}`,
          cwd: "/nonexistent",
          status: "gone",
          started_at: T - 1000 + n,
        });
      }
      seed.close();
      let reads = 0;
      class Silent extends StubRunner {
        override async usage(): Promise<never> {
          reads++;
          return new Promise<never>(() => {});
        }
      }
      spyOn(remoteRunner, "runnerFor").mockImplementation(() => new Silent());
      // Every worker call to a machine never answers; no child process starts.
      spyOn(workers, "workerClient").mockImplementation(
        () =>
          new Proxy<WorkerClient>(Object.create(null), {
            get: () => () => new Promise<never>(() => {}),
          }),
      );
      const ran: string[] = [];
      const login = loginCheck.checkLogins;
      spyOn(loginCheck, "checkLogins").mockImplementation(async (d) => {
        ran.push("login check");
        await login(d);
      });
      const gate = gateCheck.runGateCheck;
      spyOn(gateCheck, "runGateCheck").mockImplementation(async (d) => {
        ran.push("gate check");
        await gate(d);
      });
      const r = await runPoll(t);
      expect(reads).toBe(expectedReads);
      expect(r.code).toBe(0);
      expect(t.deferred()).toEqual([]);
      expect(ran).toEqual(["login check", "gate check"]);
      expect(t.events("sessions.prune-checked")).toHaveLength(1);
      // The usage reads end at 30 s and the login check at 30 s more.
      expect(r.elapsed).toBeLessThanOrEqual((30 + 30 + 10) * SEC);
    });
  }

  test("a cut-off stage cannot write when its late result arrives", async () => {
    const t = setup();
    spyOn(tick, "tickPass").mockImplementation(async () => RAN);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    let late: Promise<void> = Promise.resolve();
    spyOn(loginCheck, "checkLogins").mockImplementation((d) => {
      late = (async () => {
        await gate;
        d.store.appendEvent("late.write", {});
      })();
      return late;
    });
    const r = await runPoll(t);
    expect(r.elapsed).toBeLessThan(SERVICE_LIMIT_MS);
    expect(t.deferred()).toContain("login check");
    release();
    await expect(late).rejects.toThrow("store.appendEvent: the stage was cancelled");
    await flush();
    expect(t.events("late.write")).toHaveLength(0);
  });

  for (const stage of ["checkSessions", "tick"]) {
    test(`a cut-off ${stage} cannot write through its independently opened store`, async () => {
      const t = setup();
      let release: () => void = () => {};
      const gate = new Promise<void>((r) => (release = r));
      let late: Promise<void> = Promise.resolve();
      if (stage === "tick") {
        spyOn(tick, "tickPass").mockImplementation(async (_deps, _config, life) => {
          late = gate.then(() => {
            life.store.appendEvent("late.independent-write", {});
          });
          await late;
          return RAN;
        });
      } else {
        spyOn(lifecycle, "refreshSessions").mockImplementation(async (life) => {
          late = gate.then(() => {
            life.store.appendEvent("late.independent-write", {});
          });
          await late;
          return { ok: true, value: { rows: [], warnings: [] } };
        });
      }
      const r = await runPoll(t);
      expect(r.code).toBe(1);
      expect(t.deferred()).toContain(stage);
      release();
      await expect(late).rejects.toThrow("store.appendEvent: the stage was cancelled");
      await flush();
      expect(t.events("late.independent-write")).toHaveLength(0);
    });
  }

  test("a sweep cut off by the command budget makes no machine changes after its parallel reads", async () => {
    const provider = (instance: string) => ({
      kind: "gce",
      project: "offline",
      zone: "offline",
      instance,
      account: "offline",
    });
    const t = setup(false, {
      machines: {
        first: {
          slots: 1,
          ssh: { host: "offline.invalid", user: "offline", key: "/offline" },
          provider: { ...provider("first"), kind: "gce" },
        },
        second: {
          slots: 1,
          ssh: { host: "offline.invalid", user: "offline", key: "/offline" },
          provider: { ...provider("second"), kind: "gce" },
        },
      },
    });
    const providers = fakeProviders({ first: "running", second: "running" });
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const actualSweep = sweeper.sweepMachines;
    let late: Promise<void> = Promise.resolve();
    spyOn(sweeper, "sweepMachines").mockImplementation((deps) => {
      late = actualSweep(deps);
      return late;
    });
    // The login check would start worker calls to the offline machines; this test is about the sweep.
    spyOn(loginCheck, "checkLogins").mockImplementation(async () => {});
    spyOn(ownerReply, "readOwnerReplies").mockImplementation(async () => {
      t.clock.advance(80 * SEC);
    });
    const deps = {
      ...t.deps,
      providers: (
        config: Parameters<typeof providers.factory>[0],
        at: Parameters<typeof providers.factory>[1],
      ) => {
        const real = providers.factory(config, at);
        return {
          ...real,
          status: async () => {
            if (config.instance === "first") await gate;
            return real.status();
          },
        };
      },
    };
    const r = await runPoll({ ...t, deps });
    expect(r.code).toBe(1);
    expect(t.deferred()).toContain("sweep");
    // The sweep's own 60-second timeout has not elapsed: only the command scope cancelled it.
    expect(t.clock.now() - T).toBeLessThan(200 * SEC);
    await flush();
    expect(t.clock.pendingTimers()).toBe(0);
    expect(providers.calls).toEqual([{ instance: "second", method: "status" }]);
    release();
    await late;
    expect(providers.calls).toEqual([
      { instance: "second", method: "status" },
      { instance: "first", method: "status" },
    ]);
  });

  test("a queued move starts no mutation after its prerequisite read times out", async () => {
    const t = setup();
    const seed = t.open();
    queueMove(seed, "c1", LinearId.parse("A-1"), "in_review");
    seed.close();
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    let first = true;
    const factory = t.deps.tracker;
    const tracker: TrackerFactory = (...args) => {
      const real = factory(...args);
      return new Proxy(real, {
        get(target, prop) {
          const value = Reflect.get(target, prop);
          if (prop === "card")
            return async (...callArgs: unknown[]) => {
              if (first) {
                first = false;
                await gate;
              }
              return value.apply(target, callArgs);
            };
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    };
    const actual = sessionCommands.projectStages;
    let late: Promise<void> = Promise.resolve();
    spyOn(sessionCommands, "projectStages").mockImplementation((...args) => {
      late = actual(...args);
      return late;
    });
    spyOn(tick, "tickPass").mockImplementation(async () => RAN);
    await runPoll({ ...t, deps: { ...t.deps, tracker } });
    expect(t.read(pendingMoves)).toHaveLength(1);
    release();
    await late.catch(() => undefined);
    await flush();
    expect(t.tracker.calls.filter((call) => call.op === "setState")).toEqual([]);
    expect(t.tracker.cards.get("A-1")?.state.name).toBe("In Progress");
    const recovered = await runPoll(t);
    expect(recovered.code).toBe(0);
    expect(t.read(pendingMoves)).toEqual([]);
    expect(t.tracker.cards.get("A-1")?.state.name).toBe("In Review");
  });

  test("a fast pass runs every stage once and defers nothing", async () => {
    const t = setup();
    const stages = [
      spyOn(sessionCommands, "projectStages"),
      spyOn(reminders, "specCapReminders"),
      spyOn(polling, "pollOnce"),
      spyOn(lifecycle, "refreshSessions"),
      spyOn(ownerPush, "pushOwnerMessages"),
      spyOn(ownerReply, "readOwnerReplies"),
      spyOn(sweeper, "sweepMachines"),
      spyOn(loginCheck, "checkLogins"),
      spyOn(pruning, "pruneSessions"),
      spyOn(gateCheck, "runGateCheck"),
    ];
    const ticks = spyOn(tick, "tickPass").mockImplementation(async () => RAN);
    const r = await runPoll(t);
    for (const stage of stages) expect(stage).toHaveBeenCalledTimes(1);
    expect(r.code).toBe(0);
    expect(ticks).toHaveBeenCalledTimes(1);
    expect(t.deferred()).toEqual([]);
    expect(t.events("sessions.prune-checked")).toHaveLength(1);
    expect(r.elapsed).toBeLessThan(SERVICE_LIMIT_MS);
  });
});
