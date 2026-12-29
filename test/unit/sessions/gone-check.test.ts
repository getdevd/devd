import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { type NewSession, type SessionRow, Store } from "../../../src/core/store.ts";
import type { SessionError, SessionRunner, SessionStatus } from "../../../src/sessions/runner.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

type Mod = typeof import("../../../src/sessions/gone-check.ts");

/** Loads the module inside the test, so a base without it fails by assertion. */
async function load(): Promise<Mod> {
  const mod = await import("../../../src/sessions/gone-check.ts").catch(() => null);
  expect(mod?.markGone).toBeDefined();
  expect(mod?.findGone).toBeDefined();
  if (mod === null) throw new Error("the gone check is missing");
  return mod;
}

const GONE_CONFIRM_MS = 5_000;
const GONE_PASS_BUDGET_MS = 65_000;
const BY = "worker.ts:gone-check";
const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

const failure = (): Result<never, SessionError> =>
  err({ kind: "status-failed", detail: "no route" });

type Answer = Result<SessionStatus, SessionError> | "hang";

/** A runner whose status answers come from a script per session, one answer per read. */
function runnerOf(script: Map<string, Answer[]>): SessionRunner {
  return withStatus((ref, opts) => {
    const next = script.get(ref.sessionId)?.shift() ?? ok("running");
    if (next !== "hang") return Promise.resolve(next);
    return new Promise((resolve) => {
      opts?.signal?.addEventListener("abort", () => resolve(failure()));
    });
  });
}

/** A runner that answers status as given and nothing else. */
function withStatus(status: SessionRunner["status"]): SessionRunner {
  const runner = new StubRunner();
  runner.status = status;
  return runner;
}

function setup(n = 1) {
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const rows: SessionRow[] = [];
  for (let i = 1; i <= n; i++) {
    const row: NewSession = {
      session_id: id(i),
      name: `eng:A-${i}`,
      role: "engineer",
      card_id: `A-${i}`,
      project: "p1",
      machine: "hq",
      runtime: "claude",
      handle: `devd-session-${i}`,
      cwd: `/w/${i}`,
      status: "running",
      started_at: 5_000,
    };
    store.insertSession(row);
  }
  for (let i = 1; i <= n; i++) {
    const got = store.getSession(id(i));
    if (got === null) throw new Error("no row");
    rows.push(got);
  }
  const logger = new MemoryLogger(clock);
  const run = async (script: Map<string, Answer[]>, budget?: number) => {
    const { markGone } = await load();
    return markGone(rows, { runner: runnerOf(script), clock, logger, store }, BY, budget);
  };
  const status = (i: number) => store.getSession(id(i))?.status;
  return { clock, store, rows, logger, run, status };
}

const twice = (a: Answer, b: Answer = a) => new Map<string, Answer[]>([[id(1), [a, b]]]);
const inactive = ok<SessionStatus>("stopped");
const active = ok<SessionStatus>("running");

describe("the gone check", () => {
  test("two no-pane reads stop the unit and record a crash once", async () => {
    const s = setup();
    const runner = new StubRunner();
    runner.status_.set(id(1), "no-pane");
    const { markGone } = await load();
    const deps = { runner, clock: s.clock, logger: s.logger, store: s.store };
    await markGone(s.rows, deps, BY);
    await markGone(
      s.store.listSessions().filter((row) => row.status !== "gone"),
      deps,
      BY,
    );
    expect(runner.stops).toEqual([id(1)]);
    expect(s.store.getSession(id(1))?.status).toBe("gone");
    expect(s.store.eventsOfKind("session.exit")).toHaveLength(1);
    expect(s.store.eventsOfKind("session.exit")[0]?.data.reason).toBe("crash");
  });

  test("concurrent no-pane checks await one stop and record one exit", async () => {
    const s = setup();
    const runner = new StubRunner();
    let reads = 0;
    runner.status = async () => {
      reads++;
      return ok("no-pane");
    };
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const stopping = new Promise<void>((resolve) => {
      started = resolve;
    });
    runner.stop = async () => {
      runner.stops.push(id(1));
      started();
      await held;
      return ok("stopped");
    };
    const { markGone, findGone } = await load();
    const deps = {
      runner,
      clock: s.clock,
      logger: s.logger,
      store: s.store,
      skipDoneCleanup: true,
    };
    const first = markGone(s.rows, deps, BY);
    await stopping;
    const second = markGone(s.rows, deps, BY);
    // A separate pass reaches its second read while the first stop is held. It
    // gives an unqueued competing pass the same opportunity to reach its stop.
    const probe = new StubRunner();
    probe.status_.set(id(1), "no-pane");
    expect((await findGone(s.rows, { ...deps, runner: probe })).ok).toBe(true);
    const readsWhileHeld = reads;
    release();
    await Promise.all([first, second]);
    expect(readsWhileHeld).toBe(2);
    expect(runner.stops).toEqual([id(1)]);
    expect(s.store.eventsOfKind("session.exit")).toHaveLength(1);
    expect(
      s.store.messagesOf(["tl:p1"]).filter((m) => m.text.startsWith("A-1 ended")),
    ).toHaveLength(1);
  });

  test("a changed attempt before stop is left alone", async () => {
    const s = setup();
    const runner = new StubRunner();
    let reads = 0;
    runner.status = async () => {
      if (++reads === 2) {
        s.store.recordSessionExit(id(1), null, "prior");
        s.store.markSessionResumed(id(1));
      }
      return ok("no-pane");
    };
    const { markGone } = await load();
    await markGone(s.rows, { runner, clock: s.clock, logger: s.logger, store: s.store }, BY);
    expect(runner.stops).toEqual([]);
    expect(s.status(1)).toBe("running");
    expect(s.store.eventsOfKind("session.exit")).toHaveLength(1);
  });

  test("a failed no-pane stop keeps the row live", async () => {
    const s = setup();
    const runner = new StubRunner();
    runner.status_.set(id(1), "no-pane");
    runner.stop = async () => err({ kind: "stop-failed", detail: "failed" });
    const { markGone } = await load();
    await markGone(s.rows, { runner, clock: s.clock, logger: s.logger, store: s.store }, BY);
    expect(s.status(1)).toBe("running");
    expect(s.store.eventsOfKind("session.exit")).toHaveLength(0);
  });

  test("one active read and one inactive read keep the session running", async () => {
    const s = setup();
    await s.run(twice(active, inactive));
    expect(s.status(1)).toBe("running");
    const t = setup();
    await t.run(twice(inactive, active));
    expect(t.status(1)).toBe("running");
  });

  test("two inactive reads 5 s apart mark it gone, and the reason names the caller", async () => {
    const s = setup();
    const before = s.clock.now();
    const res = await s.run(twice(inactive));
    expect(res.recorded).toEqual([id(1)]);
    expect(s.clock.now() - before).toBe(GONE_CONFIRM_MS);
    expect(s.status(1)).toBe("gone");
    const exit = s.store.eventsOfKind("session.exit").at(-1);
    expect(exit?.data.reason).toBe(BY);
    expect(s.store.getSession(id(1))?.exit_reason).toBeNull();
  });

  test("a query error makes the session unreachable, never gone", async () => {
    const first = setup();
    await first.run(twice(failure()));
    expect(first.status(1)).toBe("unreachable");
    const second = setup();
    await second.run(twice(inactive, failure()));
    expect(second.status(1)).toBe("unreachable");
  });

  test("a second read less than 5 s after the first is never accepted", async () => {
    const s = setup();
    const early = new FakeClock(1_000_000);
    // A clock whose sleep returns at once without moving time.
    const stuck = {
      now: () => early.now(),
      sleep: async () => undefined,
      timer: early.timer.bind(early),
    };
    const { findGone } = await load();
    const pass = await findGone(
      s.rows,
      { runner: runnerOf(twice(inactive)), clock: stuck, logger: s.logger },
      GONE_PASS_BUDGET_MS,
    );
    expect(pass).toEqual({ ok: true, gone: [] });
  });

  test("the second read waits for the full 5 s, even when a sleep returns early", async () => {
    const s = setup();
    const readAt: number[] = [];
    const runner = withStatus(async () => {
      readAt.push(s.clock.now());
      return inactive;
    });
    // The first sleep moves time by 4,999 ms only.
    let sleeps = 0;
    const clock = {
      now: () => s.clock.now(),
      timer: s.clock.timer.bind(s.clock),
      sleep: async (ms: number) => {
        sleeps++;
        s.clock.advance(sleeps === 1 ? Math.min(ms, 4_999) : ms);
      },
    };
    const { markGone } = await load();
    const res = await markGone(
      s.rows,
      { runner, clock, logger: s.logger, store: s.store, skipDoneCleanup: true },
      BY,
    );
    expect(res.recorded).toEqual([id(1)]);
    expect(readAt).toHaveLength(2);
    expect((readAt[1] ?? 0) - (readAt[0] ?? 0)).toBeGreaterThanOrEqual(GONE_CONFIRM_MS);
  });

  test("a timed-out pass writes no gone record", async () => {
    const s = setup(2);
    const script = new Map<string, Answer[]>([
      [id(1), [inactive, inactive]],
      [id(2), ["hang"]],
    ]);
    const running = s.run(script, 20_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    s.clock.advance(20_000);
    const res = await running;
    expect(res).toEqual({ recorded: [], failed: true });
    expect(s.status(1)).toBe("running");
    expect(s.store.eventsOfKind("session.exit")).toEqual([]);
  });

  test("a pass whose budget runs out before the second read writes no gone record", async () => {
    const s = setup();
    const res = await s.run(twice(inactive), GONE_CONFIRM_MS);
    expect(res).toEqual({ recorded: [], failed: true });
    expect(s.status(1)).toBe("running");
    // The next pass starts its own two reads.
    expect((await s.run(twice(inactive))).recorded).toEqual([id(1)]);
  });

  test("a pass that throws after it found a candidate writes nothing for that candidate", async () => {
    const s = setup(2);
    const runner = withStatus(async (ref) => {
      if (ref.sessionId === id(2)) throw new Error("boom");
      return inactive;
    });
    const { markGone } = await load();
    const res = await markGone(
      s.rows,
      { runner, clock: s.clock, logger: s.logger, store: s.store },
      BY,
    );
    expect(res.failed).toBe(true);
    expect(s.status(1)).toBe("running");
    expect(s.store.eventsOfKind("session.exit")).toEqual([]);
  });

  test("five inactive sessions are all marked gone after one 5 s interval", async () => {
    const s = setup(5);
    const script = new Map<string, Answer[]>();
    for (let i = 1; i <= 5; i++) script.set(id(i), [inactive, inactive]);
    const before = s.clock.now();
    const res = await s.run(script);
    expect(res.recorded).toHaveLength(5);
    expect(s.clock.now() - before).toBe(GONE_CONFIRM_MS);
    for (let i = 1; i <= 5; i++) expect(s.status(i)).toBe("gone");
  });

  test("a row replaced during the wait gets no gone record", async () => {
    const s = setup();
    const runner = withStatus(async () => inactive);
    const sleeping = {
      now: () => s.clock.now(),
      timer: s.clock.timer.bind(s.clock),
      sleep: async (ms: number) => {
        s.store.deleteSession(id(1));
        s.store.insertSession({
          session_id: id(9),
          name: "eng:A-1",
          role: "engineer",
          card_id: "A-1",
          project: "p1",
          machine: "hq",
          runtime: "claude",
          handle: "devd-session-9",
          cwd: "/w/1",
          status: "running",
          started_at: 6_000,
        });
        s.clock.advance(ms);
      },
    };
    const { markGone } = await load();
    const res = await markGone(
      s.rows,
      { runner, clock: sleeping, logger: s.logger, store: s.store },
      BY,
    );
    expect(res.recorded).toEqual([]);
    expect(s.store.getSession(id(9))?.status).toBe("running");
    expect(s.store.eventsOfKind("session.exit")).toEqual([]);
  });

  test("two overlapping passes on one inactive session write one gone record", async () => {
    const s = setup();
    const [a, b] = await Promise.all([s.run(twice(inactive)), s.run(twice(inactive))]);
    expect(a.recorded.length + b.recorded.length).toBe(1);
    expect(s.store.eventsOfKind("session.exit")).toHaveLength(1);
  });

  test("a failed store write in a batch of three leaves none of the three", async () => {
    const s = setup(3);
    const script = new Map<string, Answer[]>();
    for (let i = 1; i <= 3; i++) script.set(id(i), [inactive, inactive]);
    let writes = 0;
    const write = s.store.recordSessionExit.bind(s.store);
    s.store.recordSessionExit = (...args) => {
      if (++writes === 3) throw new Error("disk full");
      return write(...args);
    };
    const res = await s.run(script);
    expect(res).toEqual({ recorded: [], failed: true });
    for (let i = 1; i <= 3; i++) expect(s.status(i)).toBe("running");
    expect(s.store.eventsOfKind("session.exit")).toEqual([]);
  });

  test("one query error on a second read spares the others", async () => {
    const s = setup(3);
    const script = new Map<string, Answer[]>([
      [id(1), [inactive, inactive]],
      [id(2), [inactive, inactive]],
      [id(3), [inactive, failure()]],
    ]);
    const res = await s.run(script);
    expect(res.recorded.sort()).toEqual([id(1), id(2)]);
    expect(s.status(3)).toBe("unreachable");
  });
});
