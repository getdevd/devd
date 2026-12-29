import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { acquireLock } from "../../../src/core/locks.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { sessionsLock } from "../../../src/sessions/spawn.ts";
import type { TickCtx } from "../../../src/tick/pass.ts";
import type { CommandResult } from "../../../src/tick/types.ts";
import type { TrackerFactory } from "../../../src/trackers/tracker.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { forbidWideTickReads } from "../../helpers/wide-reads.ts";

forbidWideTickReads();

type CallsLib = typeof import("../../../src/tick/calls.ts");
type ScopeLib = typeof import("../../../src/core/call-scope.ts");

let currentCallScope: ScopeLib["currentCallScope"] = () => undefined;

/** The new modules load inside the test, so a base without them fails by assertion. */
async function lib(): Promise<CallsLib> {
  const calls = await import("../../../src/tick/calls.ts").catch(() => null);
  const scope = await import("../../../src/core/call-scope.ts").catch(() => null);
  expect(calls?.TickCalls).toBeDefined();
  expect(scope?.currentCallScope).toBeDefined();
  if (calls === null || scope === null) throw new Error("the call modules are missing");
  currentCallScope = scope.currentCallScope;
  return calls;
}

const NONE: CommandResult = { exitCode: 0, stdout: '{"rows":[]}', stderr: "" };
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * The pass reaches each call through real file and database work, which takes a changing
 * number of event-loop turns, so a count of turns is no bound: the wait ends when the
 * thing happens, or when the test ends (its own timeout) and `over` is set.
 */
let over = false;
beforeEach(() => {
  over = false;
});
afterEach(() => {
  over = true;
});

async function until(what: string, cond: () => boolean): Promise<void> {
  while (!cond() && !over) await turn();
  if (!cond()) throw new Error(`never happened: ${what}`);
}

/** A pass over `projects`, where `hangs` names the projects whose scan never answers. */
async function world(
  projects: string[],
  hangs: ReadonlySet<string>,
  ctxHook?: (ctx: TickCtx) => void,
  extra: {
    readonly rows?: readonly Record<string, unknown>[];
    readonly config?: Config;
    readonly tracker?: TrackerFactory;
    readonly runner?: StubRunner;
  } = {},
) {
  const mod = await lib();
  const dir = tempDir();
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const scanned: string[] = [];
  const scoped: boolean[] = [];
  /** For each function a call reached: the deadline of its call scope in ms, or -1 for none. */
  const seen = new Map<string, number>();
  const note = (name: string) => seen.set(name, currentCallScope()?.limitMs ?? -1);
  const noted = <T>(name: string, value: T): T => {
    note(name);
    return value;
  };
  const config: Config = extra.config ?? {
    projects: Object.fromEntries(projects.map((p) => [p, { repo: `/r/${p}` }])),
  };
  const rowsJson: CommandResult = {
    exitCode: 0,
    stdout: JSON.stringify({ rows: extra.rows ?? [] }),
    stderr: "",
  };
  const life: LifecycleDeps = {
    store,
    clock,
    runner: new Proxy(extra.runner ?? new StubRunner(), {
      get(target, prop) {
        const value = Reflect.get(target, prop);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          note(`runner.${String(prop)}`);
          return value.apply(target, args);
        };
      },
    }),
    lockDir: join(dir, "locks"),
    rolesDir: join(dir, "roles"),
  };
  const deps: CliDeps = {
    clock,
    env: { HOME: dir, DEVD_TEST_KEY: "k" },
    cwd: dir,
    out: () => {},
    err: () => {},
    which: () => null,
    tracker:
      extra.tracker ??
      (() => {
        throw new Error("no tracker");
      }),
    reviewer: () => {
      throw new Error("never");
    },
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("never");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("never");
    },
    readStdin: async () => "",
    tick: {
      ctx: ctxHook,
      seams: {
        scan: async (project) => {
          scanned.push(project);
          scoped.push(currentCallScope() !== undefined);
          note("scan");
          return hangs.has(project) ? new Promise<CommandResult>(() => {}) : rowsJson;
        },
        raiseCap: async () => noted("raiseCap", NONE),
        spawn: async () => noted("spawn", NONE),
        worker: {
          live: async () =>
            noted(
              "worker.live",
              ok({ result: "ok", sessions: [], foreign: [], load1: 0, cores: 1 }),
            ),
          stopUnit: async () =>
            noted("worker.stopUnit", ok({ result: "stopped", session_id: "s" })),
        },
        tell: async () => noted("tell", NONE),
      },
    },
  };
  const lockPath = join(life.lockDir, "spawn.lock");
  /** Tries the lock as a second devd process would: no waiting. */
  const tryLock = async () => {
    const got = await acquireLock(lockPath, { timeoutMs: 0 }, { clock });
    got.ok && got.value.release();
    return got.ok;
  };
  const errors = () => store.eventsOfKind("tick.error").map((e) => String(e.data.error));
  return {
    CALL_MS: mod.TICK_CALL_DEADLINE_MS,
    PASS_MS: mod.TICK_PASS_BUDGET_MS,
    seen,
    clock,
    store,
    life,
    deps,
    scanned,
    scoped,
    tryLock,
    errors,
    config,
    lockPath,
  };
}

describe("tick pass with a hung call", () => {
  test("holds spawn.lock while a call in the middle hangs, cuts it at 30 s, handles the rows around it, then frees the lock", async () => {
    const w = await world(["a", "b", "c"], new Set(["b"]));
    const pass = tickPass(w.deps, w.config, w.life, main);
    await until("the hung scan began", () => w.scanned.includes("b"));
    expect(w.scanned).toEqual(["a", "b"]);
    // A second lock holder opens its own file description, as a second devd process does.
    expect(await w.tryLock()).toBe(false);
    w.clock.advance(w.CALL_MS - 1);
    await turn();
    expect(w.scanned).toEqual(["a", "b"]);
    expect(await w.tryLock()).toBe(false);
    w.clock.advance(1);
    const result = await pass;
    expect(result.kind).toBe("ran");
    expect(w.scanned).toEqual(["a", "b", "c"]);
    expect(w.errors().some((e) => e.includes("scan: no answer within 30 s; cancelled"))).toBe(true);
    expect(await w.tryLock()).toBe(true);
    expect([...w.seen.values()].every((limit) => limit > 0)).toBe(true);
  });

  test("with every row hung, stops taking rows at 150 s and frees the lock before the 180 s service timeout", async () => {
    const names = ["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8"];
    const w = await world(names, new Set(names));
    const start = w.clock.now();
    const pass = tickPass(w.deps, w.config, w.life, main);
    for (let n = 1; n <= 5; n++) {
      await until(`scan ${n} began`, () => w.scanned.length === n);
      expect(await w.tryLock()).toBe(false);
      w.clock.advance(w.CALL_MS);
    }
    await pass;
    expect(w.clock.now() - start).toBe(w.PASS_MS);
    expect(w.scanned).toEqual(["p1", "p2", "p3", "p4", "p5"]);
    expect(await w.tryLock()).toBe(true);
    // The end of the budget is an expected deferral, not a fault that counts toward the pause.
    const deferred = w.store.eventsOfKind("tick.deferral").map((e) => String(e.data.error));
    expect(deferred.some((e) => e.includes("the pass budget ended"))).toBe(true);
  });

  test("every call the pass context offers reaches its function inside a deadline", async () => {
    const ref = { sessionId: "s1", name: "eng:A-1", runtime: "claude", handle: "h" };
    const w = await world(["a"], new Set(), async (ctx) => {
      await ctx.seams.worker.live("m1");
      await ctx.seams.worker.stopUnit("m1", "s1");
      await ctx.seams.raiseCap("A-1");
      await ctx.seams.spawn([], "/r");
      await ctx.tell(["tell", "owner", "x"], undefined, undefined, "tick-flag");
      for (const m of [
        "start",
        "stop",
        "resume",
        "status",
        "usage",
        "buckets",
        "idle",
        "pane",
        "sendKeys",
        "activity",
        "machineSessions",
        "outsideWork",
        "detach",
        "once",
      ]) {
        await Reflect.get(ctx.life.runner, m)(ref, 40, {});
      }
    });
    await tickPass(w.deps, w.config, w.life, main);
    // Let the hook's calls finish: it is not awaited by the pass.
    await until("the calls ran", () => w.seen.size >= 19);
    const bare = [...w.seen.entries()].filter(([, limit]) => limit <= 0);
    expect(bare).toEqual([]);
    // Only the spawn runs whole nested commands; it gets at most the pass budget.
    const long = [...w.seen.entries()].filter(([, limit]) => limit > w.CALL_MS);
    expect(long.map(([name]) => name)).toEqual(["spawn"]);
    expect(w.seen.get("spawn") ?? 0).toBeLessThanOrEqual(w.PASS_MS);
  });

  test("the stop path of a real pass runs the tracker read, the status and the stop inside deadlines", async () => {
    const { FakeTracker, fakeFactory } = await import("../../helpers/fake-tracker.ts");
    const tracker = new FakeTracker([
      { id: "parked", name: "Parked", type: "backlog" },
      { id: "queued", name: "Queued" },
      { id: "doing", name: "Doing" },
      { id: "checking", name: "Checking" },
      { id: "done", name: "Done" },
    ]);
    tracker.put("A-1", "Done", "t", "body\n");
    const states = {
      ready: "Queued",
      in_progress: "Doing",
      in_review: "Checking",
      done: "Done",
      backlog: "Parked",
    };
    const config: Config = {
      connections: {
        one: { kind: "linear", workspace: "w", team: "A", api_key_env: "DEVD_TEST_KEY", states },
      },
      projects: { p1: { repo: "o/one", connection: "one", tracker_project: "P" } },
    };
    // Every method of the tracker notes whether it ran inside a call scope.
    const { factory } = fakeFactory({ one: tracker });
    const noting: TrackerFactory = (name, connection, key) => {
      const real = factory(name, connection, key);
      return new Proxy(real, {
        get(target, prop) {
          const value = Reflect.get(target, prop);
          if (typeof value !== "function") return value;
          return (...args: unknown[]) => {
            seenRef.set(`tracker.${String(prop)}`, currentCallScope()?.limitMs ?? -1);
            return value.apply(target, args);
          };
        },
      });
    };
    const seenRef = new Map<string, number>();
    const row = {
      card_id: "A-1",
      machine: "hq",
      state: "running",
      attention: "ok",
      idle_s: 400,
      tool_running: false,
    };
    const stub = new StubRunner();
    stub.status_.set("s1", "running");
    const w = await world(["p1"], new Set(), undefined, {
      rows: [row],
      config,
      tracker: noting,
      runner: stub,
    });
    w.store.insertSession({
      session_id: "s1",
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p1",
      machine: "hq",
      runtime: "fake",
      handle: "h",
      cwd: tempDir(),
      status: "running",
      started_at: 1,
    });
    await tickPass(w.deps, w.config, w.life, main);
    const all = new Map([...w.seen, ...seenRef]);
    for (const name of ["scan", "tracker.card", "runner.status", "runner.stop"]) {
      const limit = all.get(name);
      expect(limit).toBeDefined();
      expect(limit ?? -1).toBeGreaterThan(0);
      expect(limit ?? Number.MAX_SAFE_INTEGER).toBeLessThanOrEqual(w.CALL_MS);
    }
    expect(w.store.eventsOfKind("tick.act").map((e) => e.data.action)).toEqual(["stop"]);
  });

  test("the sessions lock is free after a pass, so a command can take it", async () => {
    const w = await world(["a"], new Set());
    await tickPass(w.deps, w.config, w.life, main);
    const lock = await sessionsLock(w.life, 0);
    expect(lock.ok).toBe(true);
    if (lock.ok) lock.value.release();
  });
});
