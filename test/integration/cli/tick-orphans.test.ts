import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { startDeadline } from "../../../src/core/deadline.ts";
import { CardId } from "../../../src/core/ids.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { machineIdle } from "../../../src/machines/idle.ts";
import type { WorkerClient } from "../../../src/remote/worker.ts";
import type {
  MachineSession,
  SessionError,
  SessionRef,
  SessionRunner,
  StopOutcome,
} from "../../../src/sessions/runner.ts";
import { sessionsLock } from "../../../src/sessions/spawn.ts";
import { DIGEST_TEXT } from "../../../src/tick/em-digest.ts";
import type { TickCtx } from "../../../src/tick/pass.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { ran, sequencedTransport } from "../../helpers/fake-transport.ts";
import { noAnswer } from "../../helpers/fake-worker.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { passTodoCards } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const HOUR = 60 * MIN;
const STATES = [
  { id: "s-backlog", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const X = "00000000-0000-4000-8000-0000000000a1";
const X2 = "00000000-0000-4000-8000-0000000000a2";
const Y = "00000000-0000-4000-8000-0000000000b1";

const machine = (host: string) => ({
  slots: 4,
  ssh: { host, user: "dev", key: "/keys/id" },
  repos: { p0: ["/w/p0"], p1: ["/w/p1"] },
});
const CONFIG = (projects: number, workers = ["w1"]) => ({
  claude_model: "claude-opus-5-5",
  machines: { hq: { slots: 4 }, ...Object.fromEntries(workers.map((w) => [w, machine(w)])) },
  connections: {
    c: {
      kind: "linear",
      workspace: "w",
      team: "A",
      api_key_env: "K",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: Object.fromEntries(
    Array.from({ length: projects }, (_, i) => [`p${i}`, { repo: `/repo/p${i}`, connection: "c" }]),
  ),
});

const unexpected = async (): Promise<never> => {
  throw new Error("devd worker stop-unit may only list, stop and sweep");
};

/** A machine whose unit ended by itself: `stop` finds it ended, and its leftovers list the id until swept. */
class EndedUnitRunner implements SessionRunner {
  readonly log: string[] = [];
  start = unexpected;
  resume = unexpected;
  status = unexpected;
  usage = unexpected;
  buckets = unexpected;
  idle = unexpected;
  pane = unexpected;
  sendKeys = unexpected;
  activity = unexpected;
  outsideWork = unexpected;
  detach = unexpected;
  once = unexpected;
  readonly left: Set<string>;
  constructor(left: Set<string>) {
    this.left = left;
  }
  async machineSessions(): Promise<Result<MachineSession[], SessionError>> {
    this.log.push("list");
    return ok([...this.left].map((sessionId) => ({ sessionId, name: null })));
  }
  async stop(): Promise<Result<StopOutcome, SessionError>> {
    this.log.push("stop");
    return ok("already-ended");
  }
  async sweep(session: SessionRef): Promise<Result<number, SessionError>> {
    this.log.push("sweep");
    this.left.delete(session.sessionId);
    return ok(1);
  }
}

type Row = Record<string, unknown> & { at: number };
type LiveAnswer = Awaited<ReturnType<WorkerClient["live"]>>;
const liveBody = (ids: string[]) => ({
  result: "ok",
  sessions: ids.map((session_id) => ({ session_id, name: "eng:x" })),
  foreign: [],
  load1: 0,
  cores: 4,
});
type StopAnswer = Awaited<ReturnType<WorkerClient["stopUnit"]>>;
const stopped = (
  id: string,
  result: "stopped" | "not-running" | "still-running" = "stopped",
): StopAnswer => ok({ result, session_id: id });
const failedStop = (): StopAnswer => ok({ result: "failed", reason: "boom" });
const live = (ids: string[], foreign = 0): LiveAnswer =>
  ok({
    result: "ok",
    sessions: ids.map((session_id) => ({ session_id, name: "eng:x" })),
    foreign: Array.from({ length: foreign }, (_, i) => ({ pid: 100 + i, command: "claude" })),
    load1: 0,
    cores: 4,
    box: { n: 0, cap: 4 },
  });

/** One store file, a fake clock, and a scripted `live` per worker; each tick opens a fresh context. */
function world(projects = 0, workers = ["w1"]) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ ...CONFIG(projects, workers), tick: { auto_spawn: true } }),
  );
  const dbPath = join(home, ".devd", "devd.db");
  const clock = new FakeClock(NOW);
  const fake = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: fake });
  const runner = new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" }));
  const calls: { alias: string; timeoutMs: number | undefined }[] = [];
  /** What `live` does for a worker; the default lists nothing. */
  const script: Record<string, () => Promise<LiveAnswer> | LiveAnswer> = {};
  /** The calls a test holds open; `release` answers them all. */
  const held: ((a: LiveAnswer) => void)[] = [];
  const hang = () => new Promise<LiveAnswer>((resolve) => held.push(resolve));
  const release = (answer: LiveAnswer = live([])) => {
    for (const resolve of held.splice(0)) resolve(answer);
  };
  /** Called with the context of each pass. */
  const hooks: { ctx: (c: TickCtx) => void; store: (s: Store) => Store } = {
    ctx: () => {},
    store: (s) => s,
  };
  const stopCalls: { alias: string; id: string; timeoutMs: number | undefined }[] = [];
  /** What `stopUnit` does for an id; the default stops it. */
  const stops: Record<string, () => Promise<StopAnswer> | StopAnswer> = {};
  const stopHeld: ((a: StopAnswer) => void)[] = [];
  const stopHang = () => new Promise<StopAnswer>((resolve) => stopHeld.push(resolve));
  const worker: Pick<WorkerClient, "live" | "stopUnit"> = {
    live: async (alias, timeoutMs) => {
      calls.push({ alias, timeoutMs });
      return (script[alias] ?? (() => live([])))();
    },
    stopUnit: async (alias, id, timeoutMs) => {
      stopCalls.push({ alias, id, timeoutMs });
      return (stops[id] ?? (() => stopped(id)))();
    },
  };
  const db = <T>(body: (s: Store) => T): T => {
    const s = Store.open(dbPath, clock);
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return body(s.value);
    } finally {
      s.value.close();
    }
  };
  passTodoCards(fake, db);
  db((s) => {
    for (const w of workers)
      s.setMachinePower({ machine: w, state: "running", changed_at: NOW, idle_polls: 0 });
  });
  let n = 0;
  function row(
    over: Partial<NewSession> & { card?: string; gone?: boolean; exit?: "done" | null } = {},
  ): string {
    const id = over.session_id ?? `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
    db((s) => {
      s.insertSession({
        session_id: id,
        name: "eng:x",
        role: "engineer",
        card_id: over.card ?? "A-1",
        project: "p0",
        machine: over.machine ?? "w1",
        runtime: "fake",
        handle: id,
        cwd: home,
        status: "running",
        started_at: 1_000,
      });
      if (over.gone === true) s.recordSessionExit(id, over.exit === undefined ? "done" : over.exit);
    });
    return id;
  }
  async function tick(
    seams: Partial<CliDeps["tick"] & object>["seams"] = {},
    over = {},
    ownWorker = true,
  ) {
    const deps: CliDeps = {
      clock,
      env: { HOME: home, K: "key" },
      cwd: "/nonexistent",
      out: () => {},
      err: () => {},
      which: () => null,
      tracker: factory,
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => runner,
      git: gitRunner,
      codeHost: () => {
        throw new Error("no code host");
      },
      readStdin: async () => "",
      // A pane read of a running row on a worker fails at once, never over the network.
      transport: { exec: async () => ran(1, "") },
      ...over,
      tick: {
        ctx: (c) => hooks.ctx(c),
        store: (s) => hooks.store(s),
        seams: {
          scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
          raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
          spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
          ...(ownWorker ? { worker } : {}),
          ...seams,
        },
      },
    };
    return main(["tick"], deps);
  }
  const events = (...kinds: string[]) =>
    db((s) => s.eventsOfKind(...kinds).map((e): Row => ({ ...e.data, kind: e.kind, at: e.at })));
  /** The checks of the worker machines; HQ has its own check of its units. */
  const checks = () => events("tick.orphan-check").filter((e) => e.machine !== "hq");
  const seen = () =>
    events("tick.orphan-seen").map((e) => ({
      at: e.at - NOW,
      m: e.machine,
      id: e.session,
      r: e.reason,
    }));
  const stoppedEvents = () =>
    events("session.orphan-stopped").map((e) => ({ m: e.machine, id: e.session, r: e.reason }));
  const clears = () =>
    events("tick.orphan-clear").map((e) => ({ at: e.at - NOW, m: e.machine, id: e.session }));
  return {
    hang,
    release,
    fake,
    home,
    clock,
    db,
    tick,
    row,
    calls,
    stopCalls,
    hooks,
    stops,
    stopHang,
    stopHeld,
    script,
    events,
    checks,
    seen,
    clears,
    stoppedEvents,
    runner,
    worker,
  };
}

/**
 * Waits for the `n`th live call of a pass, then lets the stage deadline pass. The deadline
 * passes also when the wait fails, so the pass always ends and releases its locks.
 */
async function pastDeadline(
  w: ReturnType<typeof world>,
  running: Promise<number>,
  n: number,
  late?: LiveAnswer,
) {
  let ended = false;
  const done = running.then(() => {
    ended = true;
  });
  try {
    // A bounded handshake: the pass either starts the call within these turns or the test fails.
    for (let i = 0; i < 2000 && w.calls.length < n; i++)
      await new Promise<void>((resolve) => setImmediate(resolve));
    expect(w.calls.length).toBeGreaterThanOrEqual(n);
    // Exactly the stage budget: the pass must end on this much time and no more.
    w.clock.advance(60_000);
    expect((await startDeadline(2_000).within(done)).done).toBe(true);
  } finally {
    // Cleanup only: release the held calls, and give a pass that is still running more time.
    w.release(late);
    for (let i = 0; i < 2000 && !ended; i++) {
      w.clock.advance(60_000);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    // A pass that still has not ended fails the test here, within a real deadline.
    expect((await startDeadline(2_000).within(done)).done).toBe(true);
  }
}

const at = (w: ReturnType<typeof world>, min: number) => {
  w.clock.advance(NOW + min * MIN - w.clock.now());
};

describe("devd tick, orphan check", () => {
  test("records a spell once, checks every 10 minutes, and stops nothing", async () => {
    const w = world();
    w.script.w1 = () => live([X]);
    await w.tick();
    expect(w.seen()).toEqual([{ at: 0, m: "w1", id: X, r: "no-row" }]);
    at(w, 5);
    await w.tick();
    expect(w.calls).toHaveLength(1);
    for (const min of [10, 20]) {
      at(w, min);
      await w.tick();
    }
    expect(w.calls).toHaveLength(3);
    expect(w.seen()).toHaveLength(1);
    expect(w.checks()).toHaveLength(3);
    expect(w.runner.stops).toEqual([]);
    expect(w.events("tick.error")).toEqual([]);
  });

  test("a spell clears when X is absent and opens again when it returns", async () => {
    const w = world();
    const present = [true, false, false, true, true, false, false];
    let i = 0;
    w.script.w1 = () => live(present[i++] ? [X] : []);
    for (const [k] of present.entries()) {
      at(w, k * 10);
      await w.tick();
    }
    expect(w.seen().map((e) => e.at / MIN)).toEqual([0, 30]);
    expect(w.clears().map((e) => e.at / MIN)).toEqual([10, 50]);
    expect(w.clears().every((e) => e.m === "w1" && e.id === X)).toBe(true);
  });

  describe("the orphan rule", () => {
    const done = (w: ReturnType<typeof world>, card: string, ageMs: number) => {
      w.db((s) => s.appendEvent("card.done", { card }));
      return ageMs;
    };
    const cases: {
      name: string;
      setup: (w: ReturnType<typeof world>) => string;
      reason: "ended" | null;
    }[] = [
      {
        name: "a gone row whose only card.done is 25 hours old",
        setup: (w) => {
          const id = w.row({ card: "A-2", gone: true });
          done(w, "A-2", 0);
          w.db((s) => s.endCard("A-2", "done"));
          w.clock.advance(25 * HOUR);
          return id;
        },
        reason: "ended",
      },
      {
        name: "a gone row with a landing and no card.done",
        setup: (w) => {
          const id = w.row({ card: "A-3", gone: true });
          w.db((s) =>
            s.recordMerge({
              card_id: CardId.parse("A-3"),
              repo: "r",
              merge_time: NOW,
              card_class: "1-3",
            }),
          );
          w.db((s) => s.endCard("A-3", "done"));
          return id;
        },
        reason: "ended",
      },
      {
        name: "a gone row with neither",
        setup: (w) => w.row({ card: "A-4", gone: true, exit: null }),
        reason: null,
      },
      { name: "a running row", setup: (w) => w.row({ card: "A-5" }), reason: null },
      {
        name: "a gone row with a card.done 1 hour old",
        setup: (w) => {
          const id = w.row({ card: "A-6", gone: true, exit: null });
          done(w, "A-6", 0);
          w.clock.advance(HOUR);
          return id;
        },
        reason: null,
      },
      {
        name: "a gone row with a landing and a card.blocked 1 hour old",
        setup: (w) => {
          const id = w.row({ card: "A-7", gone: true, exit: null });
          w.db((s) => {
            s.recordMerge({
              card_id: CardId.parse("A-7"),
              repo: "r",
              merge_time: NOW,
              card_class: "1-3",
            });
            s.appendEvent("card.blocked", { card: "A-7" });
          });
          w.clock.advance(HOUR);
          return id;
        },
        reason: null,
      },
    ];
    for (const c of cases) {
      test(`${c.name} is ${c.reason === null ? "not recorded" : "recorded"}`, async () => {
        const w = world();
        const id = c.setup(w);
        w.script.w1 = () => live([id]);
        await w.tick();
        expect(w.calls).toHaveLength(1);
        expect(w.seen().map((e) => [e.id, e.r])).toEqual(c.reason === null ? [] : [[id, c.reason]]);
      });
    }

    test("a running row for a recorded X clears its spell", async () => {
      const w = world();
      w.script.w1 = () => live([X]);
      await w.tick();
      w.row({ session_id: X });
      at(w, 10);
      await w.tick();
      expect(w.clears().map((e) => e.id)).toEqual([X]);
    });
  });

  test("only the orphans of a reply are recorded, and only a missing one clears", async () => {
    const w = world();
    w.row({ session_id: Y });
    let reply = [X, X2, Y];
    w.script.w1 = () => live(reply, 1);
    await w.tick();
    expect(w.seen().map((e) => e.id)).toEqual([X, X2]);
    reply = [X2, Y];
    at(w, 10);
    await w.tick();
    expect(w.clears().map((e) => e.id)).toEqual([X]);
  });

  test("each machine has its own spell, and a failed worker leaves the others checked", async () => {
    const w = world(0, ["w1", "w2"]);
    w.script.w1 = () => live([X]);
    w.script.w2 = () => live([X]);
    await w.tick();
    expect(w.seen().map((e) => [e.m, e.id])).toEqual([
      ["w1", X],
      ["w2", X],
    ]);
    w.script.w1 = () => {
      throw new Error("down");
    };
    w.script.w2 = () => live([]);
    at(w, 10);
    await w.tick();
    expect(w.calls.map((c) => c.alias)).toEqual(["w1", "w2", "w1", "w2"]);
    expect(w.clears().map((e) => [e.m, e.id])).toEqual([["w2", X]]);
    expect(w.seen()).toHaveLength(2);
  });

  describe("a failed live call", () => {
    const forms: [string, () => Promise<LiveAnswer> | LiveAnswer][] = [
      [
        "throws",
        () => {
          throw new Error("boom");
        },
      ],
      ["returns a call error", () => noAnswer("no answer")],
      ["gets a failed reply", () => ok({ result: "failed", reason: "tmux broke" })],
    ];
    for (const [name, fn] of forms) {
      test(`${name}: one error, one check, a retry in 10 minutes`, async () => {
        const w = world();
        w.script.w1 = fn;
        await w.tick();
        expect(w.events("tick.error").map((e) => e.stage)).toEqual(["orphan"]);
        expect(w.checks()).toHaveLength(1);
        expect(w.seen()).toEqual([]);
        expect(w.clears()).toEqual([]);
        at(w, 9);
        await w.tick();
        expect(w.calls).toHaveLength(1);
        at(w, 10);
        await w.tick();
        expect(w.calls).toHaveLength(2);
      });
    }

    test("a call abandoned at the deadline: the same", async () => {
      const w = world();
      w.script.w1 = w.hang;
      const running = w.tick();
      await pastDeadline(w, running, 1);
      expect(w.events("tick.error").map((e) => e.stage)).toEqual(["orphan"]);
      expect(w.checks()).toHaveLength(1);
      expect(w.seen()).toEqual([]);
      at(w, 11);
      w.script.w1 = () => live([]);
      await w.tick();
      expect(w.calls).toHaveLength(2);
    });
  });

  test("workers that are stopped, have a spawn in flight, or are HQ are not called", async () => {
    const w = world(0, ["w1", "w2", "w3"]);
    w.db((s) => {
      s.setMachinePower({ machine: "w1", state: "stopped", changed_at: NOW, idle_polls: 0 });
      // HQ is running too, with no spawn in flight: only its name keeps it out.
      s.setMachinePower({ machine: "hq", state: "running", changed_at: NOW, idle_polls: 0 });
      s.addSpawnIntent("i1", "w2", HOUR);
    });
    await w.tick();
    expect(w.calls.map((c) => c.alias)).toEqual(["w3"]);
  });

  test("the orphan check runs before a spawn that loses the sessions lock", async () => {
    const w = world(1);
    w.db((store) => addLiveTl(store, ["p0"], w.clock.now()));
    w.runner.statusOf.set("test-tl-p0", ok("running"));
    w.runner.panes.set("test-tl-p0", "live");
    Object.assign(w.runner, { probeLive: async () => ok(true) });
    w.fake.put("MOX-9", "Todo");
    // The spawn runs with the lock released; another holder takes it and keeps it.
    const held: { lock: { release(): void } | null } = { lock: null };
    const spawn = async () => {
      const lock = await sessionsLock({ lockDir: join(w.home, ".devd", "locks"), clock: w.clock });
      if (lock.ok) held.lock = lock.value;
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    await w.tick({ spawn });
    held.lock?.release();
    expect(held.lock).not.toBeNull();
    // The check ran first, so the lock the spawn lost cannot stop it.
    expect(w.calls).toHaveLength(1);
  });

  test("zero projects still check; two projects make one call per worker", async () => {
    const none = world(0, ["w1", "w2"]);
    await none.tick();
    expect(none.calls.map((c) => c.alias)).toEqual(["w1", "w2"]);
    const two = world(2, ["w1", "w2"]);
    await two.tick();
    expect(two.calls.map((c) => c.alias)).toEqual(["w1", "w2"]);
  });

  test("the stage ends at 60 s, calls no other worker, and a late reply writes nothing", async () => {
    const w = world(0, ["w1", "w2"]);
    w.script.w1 = w.hang;
    const running = w.tick();
    // The held call is answered with an orphan after the stage gave it up.
    await pastDeadline(w, running, 1, live([X]));
    expect(w.calls.map((c) => c.alias)).toEqual(["w1"]);
    expect(w.calls[0]?.timeoutMs).toBe(60_000);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(w.seen()).toEqual([]);
    // w1 hangs on every pass and is due again, w2 was never checked: w2 goes first.
    at(w, 12);
    w.script.w1 = w.hang;
    const again = w.tick();
    await pastDeadline(w, again, 3);
    expect(w.calls.map((c) => c.alias)).toEqual(["w1", "w2", "w1"]);
  });

  test("the default client sends the time left as the call timeout", async () => {
    const w = world();
    const transport = sequencedTransport([ran(0, `${JSON.stringify(liveBody([X]))}\n`)]);
    const code = await w.tick({}, { transport }, false);
    expect(code).toBe(0);
    expect(transport.calls).toHaveLength(1);
    expect(transport.calls[0]?.machine).toBe("w1");
    expect(transport.calls[0]?.argv).toEqual(["devd", "worker", "live"]);
    expect(transport.calls[0]?.opts.timeoutMs).toBe(60_000);
    expect(w.seen().map((e) => e.id)).toEqual([X]);
  });

  describe("stopping an orphan", () => {
    /** A scripted `live` that lists what `present` holds; a stop removes the id. */
    const listing = (w: ReturnType<typeof world>, present: Set<string>, alias = "w1") => {
      w.script[alias] = () => live([...present]);
    };
    /** Lets the event loop turn up to `max` times, or until `done`. */
    const turns = async (done: () => boolean, max = 2000) => {
      for (let i = 0; i < max && !done(); i++)
        await new Promise<void>((resolve) => setImmediate(resolve));
    };
    const stopTimes = (w: ReturnType<typeof world>) => w.stopCalls.map((c) => c.id);
    const errors = () => (w: ReturnType<typeof world>) =>
      w.events("tick.error").map((e) => e.stage);

    test("stops after 30 minutes, once, and the worker is then idle", async () => {
      const w = world();
      const present = new Set([X]);
      listing(w, present);
      w.stops[X] = () => {
        present.delete(X);
        return stopped(X);
      };
      const idle = () =>
        machineIdle(
          {
            store: { runningSessions: () => [], activeSpawnIntents: () => [] },
            worker: {
              ...w.worker,
              status: async () => {
                throw new Error("none");
              },
            },
          },
          "w1",
        );
      for (const min of [0, 10, 20, 29]) {
        at(w, min);
        await w.tick();
      }
      expect(w.stopCalls).toEqual([]);
      expect((await idle()).idle).toBe(false);
      at(w, 30);
      await w.tick();
      expect(stopTimes(w)).toEqual([X]);
      expect(w.stoppedEvents()).toEqual([{ m: "w1", id: X, r: "no-row" }]);
      expect((await idle()).idle).toBe(true);
      expect(w.events("tick.error")).toEqual([]);
    });

    test("devd tick stops an Engineer with an open wait and does not resume it until the wait ends", async () => {
      const w = world(1);
      const id = w.row({ machine: "hq" });
      const stub = new StubRunner();
      stub.activity = async () => ok({ quiet_s: 0, tool_running: false });
      stub.status_.set(id, "running");
      w.db((s) => {
        s.setWait(id, "the nightly build", 30);
      });
      const code = await w.tick({}, { runner: () => stub });
      expect(w.events("tick.error")).toEqual([]);
      expect(code).toBe(0);
      expect(stub.stops).toEqual([id]);
      expect(w.db((s) => s.runningSessions())).toEqual([]);
      w.clock.advance(10 * MIN);
      await w.tick({}, { runner: () => stub });
      expect(stub.resumes).toEqual([]);
      expect(w.events("tick.error")).toEqual([]);
    });

    test("a unit that ended by itself stops at the first stop and no tick logs an error", async () => {
      const w = world();
      // The state of the affected worker units: the unit has ended, a process of the session still lists its id.
      const left = new Set([X]);
      listing(w, left);
      const wdir = tempDir();
      mkdirSync(join(wdir, ".devd"));
      writeFileSync(
        join(wdir, ".devd", "config.json"),
        JSON.stringify({ claude_model: "claude-opus-5-5" }),
      );
      const wrunner = new EndedUnitRunner(left);
      w.stops[X] = async () => {
        let out = "";
        const code = await main(["worker", "stop-unit"], {
          clock: w.clock,
          env: { HOME: wdir },
          cwd: "/nonexistent",
          out: (t) => {
            out += t;
          },
          err: () => {},
          which: () => null,
          tracker: () => {
            throw new Error("no tracker");
          },
          reviewer: () => {
            throw new Error("no reviewer");
          },
          verifyResults: storedVerifyResults,
          runner: () => wrunner,
          git: gitRunner,
          codeHost: () => {
            throw new Error("no code host");
          },
          readStdin: async () => JSON.stringify({ session_id: X }),
        });
        expect(code).toBe(0);
        return ok(
          z
            .object({
              result: z.enum(["stopped", "not-running", "still-running"]),
              session_id: z.string(),
            })
            .parse(JSON.parse(out)),
        );
      };
      for (const min of [0, 10, 20, 30, 40, 50]) {
        at(w, min);
        await w.tick();
      }
      expect(wrunner.log).toEqual(["list", "stop", "sweep", "list"]);
      expect(left.size).toBe(0);
      expect(w.stoppedEvents()).toEqual([{ m: "w1", id: X, r: "no-row" }]);
      expect(w.events("tick.error")).toEqual([]);
    });

    test("a spell cleared at 10 minutes restarts the grace", async () => {
      const w = world();
      const shown = [true, false, true, true, true, true];
      let i = 0;
      w.script.w1 = () => live(shown[i++] ? [X] : []);
      for (let k = 0; k < 5; k++) {
        at(w, k * 10);
        await w.tick();
      }
      expect(w.stopCalls).toEqual([]);
      at(w, 50);
      await w.tick();
      expect(stopTimes(w)).toEqual([X]);
    });

    test("a gone row of an ended card is stopped with ended; a failed live call delays it", async () => {
      const w = world();
      const id = w.row({ card: "A-3", gone: true });
      w.db((s) =>
        s.recordMerge({
          card_id: CardId.parse("A-3"),
          repo: "r",
          merge_time: NOW - 5 * HOUR,
          card_class: "1-3",
        }),
      );
      w.db((s) => s.endCard("A-3", "done"));
      w.clock.advance(25 * HOUR);
      const t0 = w.clock.now();
      const go = (min: number) => w.clock.advance(t0 + min * MIN - w.clock.now());
      w.script.w1 = () => live([id]);
      await w.tick();
      go(10);
      await w.tick();
      go(20);
      await w.tick();
      go(30);
      w.script.w1 = () => {
        throw new Error("down");
      };
      await w.tick();
      expect(w.stopCalls).toEqual([]);
      go(40);
      w.script.w1 = () => live([id]);
      await w.tick();
      expect(stopTimes(w)).toEqual([id]);
      expect(w.stoppedEvents()).toEqual([{ m: "w1", id, r: "ended" }]);
    });

    test.each<[string, () => StopAnswer]>([
      ["still-running", () => stopped(X, "still-running")],
      ["failed", () => failedStop()],
      [
        "a call error",
        () => {
          throw new Error("ssh down");
        },
      ],
    ])("%s records a stop error and is tried at the next check", async (_name, answer) => {
      const w = world();
      w.script.w1 = () => live([X]);
      w.stops[X] = answer;
      for (const min of [0, 10, 20, 30]) {
        at(w, min);
        await w.tick();
      }
      expect(stopTimes(w)).toEqual([X]);
      expect(errors()(w)).toEqual(["stop"]);
      expect(w.stoppedEvents()).toEqual([]);
      at(w, 40);
      await w.tick();
      expect(stopTimes(w)).toEqual([X, X]);
      expect(errors()(w)).toEqual(["stop", "stop"]);
    });

    test("not-running clears the spell and writes no stopped event", async () => {
      const w = world();
      w.script.w1 = () => live([X]);
      w.stops[X] = () => stopped(X, "not-running");
      for (const min of [0, 10, 20, 30]) {
        at(w, min);
        await w.tick();
      }
      expect(stopTimes(w)).toEqual([X]);
      expect(w.clears().map((c) => c.id)).toEqual([X]);
      expect(w.stoppedEvents()).toEqual([]);
      expect(w.events("tick.error")).toEqual([]);
    });

    test("stops only the due orphans; one failure does not block the next", async () => {
      const w = world();
      const y = w.row({ card: "A-9" });
      w.script.w1 = () => live([X, X2, y]);
      w.stops[X] = () => failedStop();
      for (const min of [0, 10, 20]) {
        at(w, min);
        await w.tick();
      }
      const Z = "00000000-0000-4000-8000-0000000000c1";
      w.script.w1 = () => live([X, X2, y, Z]);
      at(w, 30);
      await w.tick();
      expect(stopTimes(w)).toEqual([X, X2]);
      expect(w.stoppedEvents()).toEqual([{ m: "w1", id: X2, r: "no-row" }]);
      expect(w.seen().filter((e) => e.id === Z)).toHaveLength(1);
    });

    test("an unlisted id and an id with a running row are not stopped", async () => {
      const w = world();
      w.script.w1 = () => live([X, Y]);
      for (const min of [0, 10, 20]) {
        at(w, min);
        await w.tick();
      }
      // Y gets an HQ row; X is no longer listed.
      w.row({ session_id: Y });
      w.script.w1 = () => live([Y]);
      at(w, 30);
      await w.tick();
      expect(w.stopCalls).toEqual([]);
    });

    test("the same id on two workers is stopped only where it is past its grace", async () => {
      const w = world(0, ["w1", "w2"]);
      w.script.w1 = () => live([X]);
      for (const min of [0, 10, 20]) {
        at(w, min);
        await w.tick();
      }
      w.script.w2 = () => live([X]);
      at(w, 30);
      await w.tick();
      expect(w.stopCalls.map((c) => [c.alias, c.id])).toEqual([["w1", X]]);
      expect(w.stoppedEvents()).toEqual([{ m: "w1", id: X, r: "no-row" }]);
    });

    test("the stop runs before a spawn that loses the sessions lock", async () => {
      const w = world(1);
      w.script.w1 = () => live([X]);
      for (const min of [0, 10, 20]) {
        at(w, min);
        await w.tick();
      }
      at(w, 30);
      const held: { lock: { release(): void } | null } = { lock: null };
      const spawn = async () => {
        const lock = await sessionsLock({
          lockDir: join(w.home, ".devd", "locks"),
          clock: w.clock,
        });
        if (lock.ok) held.lock = lock.value;
        return { exitCode: 0, stdout: "", stderr: "" };
      };
      w.db((store) => addLiveTl(store, ["p0"], w.clock.now()));
      w.runner.statusOf.set("test-tl-p0", ok("running"));
      w.runner.panes.set("test-tl-p0", "live");
      Object.assign(w.runner, { probeLive: async () => ok(true) });
      w.fake.put("MOX-9", "Todo");
      await w.tick({ spawn });
      held.lock?.release();
      expect(held.lock).not.toBeNull();
      // The check ran first, so the lock the spawn lost cannot stop the stop.
      expect(w.stopCalls.map((c) => c.id)).toEqual([X]);
    });

    test("a lock lost during live, or after the first stop, starts no further stop", async () => {
      const w = world();
      w.script.w1 = () => live([X, X2]);
      for (const min of [0, 10, 20]) {
        at(w, min);
        await w.tick();
      }
      let grabbed: TickCtx | null = null;
      w.hooks.ctx = (c) => {
        grabbed = c;
      };
      at(w, 30);
      w.script.w1 = () => {
        if (grabbed !== null) grabbed.lockLost = "lost";
        return live([X, X2]);
      };
      await w.tick();
      expect(w.stopCalls).toEqual([]);
      at(w, 40);
      w.script.w1 = () => live([X, X2]);
      w.stops[X] = () => {
        if (grabbed !== null) grabbed.lockLost = "lost";
        return stopped(X);
      };
      await w.tick();
      expect(w.stopCalls.map((c) => c.id)).toEqual([X]);
    });

    test("a 20 s live then a stop: the stop is cut at the 30 s call deadline and a late reply writes nothing", async () => {
      const w = world();
      w.script.w1 = () => live([X]);
      for (const min of [0, 10, 20]) {
        at(w, min);
        await w.tick();
      }
      at(w, 30);
      w.script.w1 = async () => {
        w.clock.advance(20_000);
        return live([X]);
      };
      w.stops[X] = w.stopHang;
      const running = w.tick();
      try {
        await turns(() => w.stopCalls.length >= 1);
        expect(w.stopCalls).toHaveLength(1);
        expect(w.stopCalls[0]?.timeoutMs).toBe(40_000);
        w.clock.advance(30_000);
        expect((await startDeadline(2_000).within(running)).done).toBe(true);
        for (const resolve of w.stopHeld.splice(0)) resolve(stopped(X));
        await turns(() => false, 20);
        expect(w.stoppedEvents()).toEqual([]);
        expect(errors()(w)).toEqual(["stop"]);
      } finally {
        // Cleanup only: answer any held stop and give a pass still running more time.
        for (const resolve of w.stopHeld.splice(0)) resolve(stopped(X));
        w.clock.advance(60_000);
        expect((await startDeadline(2_000).within(running)).done).toBe(true);
      }
    });

    test("when w1's live and stop take 50 s together, w2's live gets at most 10 s", async () => {
      const w = world(0, ["w1", "w2"]);
      w.script.w1 = () => live([X]);
      for (const min of [0, 10, 20]) {
        at(w, min);
        await w.tick();
      }
      at(w, 30);
      w.script.w1 = async () => {
        w.clock.advance(20_000);
        return live([X]);
      };
      w.stops[X] = async () => {
        w.clock.advance(30_000);
        return stopped(X);
      };
      const before = w.calls.length;
      await w.tick();
      expect(w.stopCalls.map((c) => c.id)).toEqual([X]);
      expect(w.calls.slice(before).map((c) => [c.alias, c.timeoutMs])).toEqual([
        ["w1", 60_000],
        ["w2", 10_000],
      ]);
    });

    test("the default client sends stop-unit with the session id and the time left", async () => {
      const w = world();
      w.script.w1 = () => live([X]);
      for (const min of [0, 10, 20]) {
        at(w, min);
        await w.tick();
      }
      at(w, 30);
      const transport = sequencedTransport([
        ran(0, `${JSON.stringify(liveBody([X]))}\n`),
        ran(0, `${JSON.stringify({ result: "stopped", session_id: X })}\n`),
      ]);
      const code = await w.tick({}, { transport }, false);
      expect(code).toBe(0);
      expect(transport.calls.map((c) => c.argv)).toEqual([
        ["devd", "worker", "live"],
        ["devd", "worker", "stop-unit"],
      ]);
      expect(transport.calls[1]?.opts.stdin).toBe(JSON.stringify({ session_id: X }));
      expect(transport.calls[1]?.opts.timeoutMs).toBe(60_000);
      expect(w.stoppedEvents()).toHaveLength(1);
    });
  });
});

describe("devd tick asks the EM for a digest", () => {
  const withEm = (w: ReturnType<typeof world>) =>
    w.db((s) =>
      s.insertSession({
        session_id: "em1",
        name: "em",
        role: "em",
        card_id: null,
        project: null,
        machine: "hq",
        runtime: "fake",
        handle: "em1",
        cwd: w.home,
        status: "running",
        started_at: NOW - 2 * HOUR,
      }),
    );
  const digests = (w: ReturnType<typeof world>) =>
    w.db((s) =>
      s
        .messagesOf(["em"])
        .filter(
          (m) => m.from_addr === "tick" && m.to_addr === "em" && m.text.startsWith("digest:"),
        ),
    );

  test.each([0, 2])(
    "with %d projects one digest is stored and a second run adds none",
    async (n) => {
      const w = world(n);
      withEm(w);
      await w.tick();
      expect(digests(w).map((m) => m.text)).toEqual([
        `${DIGEST_TEXT}\nFYI: Digest 08:00 UTC — nothing needs you.\nMoved: nothing.\nStuck: nothing.\nYou: nothing.\nSpend today: 0.00 USD; no card landed (24 h)`,
      ]);
      await w.tick();
      expect(digests(w)).toHaveLength(1);
    },
  );

  test("with no EM row nothing is stored", async () => {
    const w = world(0);
    await w.tick();
    expect(digests(w)).toEqual([]);
  });

  test("a lost lock stores no digest", async () => {
    const w = world(0);
    withEm(w);
    w.hooks.ctx = (c) => {
      c.lockLost = "lost";
    };
    await w.tick();
    expect(digests(w)).toEqual([]);
  });

  test("a throwing addMessage fails the pass and records one tick.error", async () => {
    const w = world(0);
    withEm(w);
    w.hooks.store = (s) =>
      new Proxy(s, {
        get(target, prop) {
          if (prop === "addDevdMessage")
            return (m: Parameters<Store["addDevdMessage"]>[0]) => {
              if (m.to === "em") throw new Error("boom");
              return target.addDevdMessage(m);
            };
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
    const code = await w.tick();
    expect(code).not.toBe(0);
    const errors = w.events("tick.error");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ project: "", card: null, stage: "record", error: "boom" });
  });
});
