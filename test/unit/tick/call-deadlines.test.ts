import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import type {
  SessionError,
  SessionRef,
  SessionRunner,
  StopOutcome,
} from "../../../src/sessions/runner.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

type CallsLib = typeof import("../../../src/tick/calls.ts");
type ScopeLib = typeof import("../../../src/core/call-scope.ts");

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

let currentCallScope: ScopeLib["currentCallScope"] = () => undefined;

const never = () => new Promise<never>(() => {});
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const REF: SessionRef = { sessionId: "s1", name: "eng:A-1", runtime: "claude", handle: "h" };

async function until(what: string, cond: () => boolean): Promise<void> {
  for (let i = 0; i < 2_000 && !cond(); i++) await turn();
  if (!cond()) throw new Error(`never happened: ${what}`);
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Every method of the runner interface; a new method makes this object fail to compile. */
const RUNNER_METHODS: Record<keyof SessionRunner, true> = {
  probeLive: true,
  start: true,
  stop: true,
  sweep: true,
  resume: true,
  status: true,
  usage: true,
  buckets: true,
  idle: true,
  pane: true,
  endedPane: true,
  sendKeys: true,
  activity: true,
  scan: true,
  machineSessions: true,
  machineSessionsStrict: true,
  loadedUnits: true,
  attemptUnitAbsent: true,
  outsideWork: true,
  detach: true,
  once: true,
};
const METHOD_NAMES = Object.keys(RUNNER_METHODS);

/** A runner that notes, for each method, whether it was called inside a call scope. */
function scopeNoting(scoped: Map<string, boolean>, prefix: string): StubRunner {
  return new Proxy(new StubRunner(), {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        scoped.set(`${prefix}.${String(prop)}`, currentCallScope() !== undefined);
        return value.apply(target, args);
      };
    },
  });
}

class HungStop extends StubRunner {
  override async stop(_s: SessionRef): Promise<Result<StopOutcome, SessionError>> {
    return never();
  }
}

function lifeOf(clock: FakeClock, rest: Partial<LifecycleDeps> & Pick<LifecycleDeps, "runner">) {
  const dir = tempDir();
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const life: LifecycleDeps = {
    store: opened.value,
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: join(dir, "roles"),
    ...rest,
  };
  return life;
}

describe("tick call deadlines", () => {
  test("life forwards the submission callback even when delivery times out", async () => {
    const { TickCalls, TickCallError, TICK_CALL_DEADLINE_MS } = await lib();
    const clock = new FakeClock(0);
    let submitted = 0;
    let entered = false;
    const life = lifeOf(clock, {
      runner: new StubRunner(),
      typeInto: async (_row, _text, onSubmitted) => {
        entered = true;
        onSubmitted?.();
        return never();
      },
    });
    life.store.insertSession({
      session_id: REF.sessionId,
      name: REF.name,
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: tempDir(),
      status: "running",
      started_at: 1,
    });
    const row = life.store.getSession(REF.sessionId);
    if (row === null) throw new Error("session missing");
    const typeInto = new TickCalls(clock).life(life).typeInto;
    if (typeInto === undefined) throw new Error("typeInto missing");
    const result = typeInto(row, "message", () => submitted++).catch((e: unknown) => e);
    await until("typing began", () => entered);
    expect(submitted).toBe(1);
    clock.advance(TICK_CALL_DEADLINE_MS);
    expect(await result).toBeInstanceOf(TickCallError);
    expect(submitted).toBe(1);
  });

  test("the deadlines are named constants: 30 s a call, 150 s a pass", async () => {
    const { TICK_CALL_DEADLINE_MS, TICK_PASS_BUDGET_MS } = await lib();
    expect(TICK_CALL_DEADLINE_MS).toBe(30_000);
    expect(TICK_PASS_BUDGET_MS).toBe(150_000);
  });

  test("a call that never returns is cut at 30 s and the next call runs", async () => {
    const { TickCalls, TickCallError, TICK_CALL_DEADLINE_MS } = await lib();
    const clock = new FakeClock(0);
    const calls = new TickCalls(clock);
    let ended = false;
    const hung = calls.call("machine", never).catch((e: unknown) => {
      ended = true;
      return e;
    });
    clock.advance(TICK_CALL_DEADLINE_MS - 1);
    await turn();
    expect(ended).toBe(false);
    clock.advance(1);
    const error = await hung;
    expect(error).toBeInstanceOf(TickCallError);
    expect(messageOf(error)).toContain("no answer within 30 s");
    expect(await calls.call("next", async () => "ok")).toBe("ok");
  });

  test("a call gets only what is left of the pass budget", async () => {
    const { TickCalls } = await lib();
    const clock = new FakeClock(0);
    const calls = new TickCalls(clock, { budgetMs: 40_000 });
    const first = calls.call("a", never).catch((e: unknown) => e);
    clock.advance(30_000);
    await first;
    const second = calls.call("b", never).catch((e: unknown) => e);
    clock.advance(10_000);
    expect(messageOf(await second)).toContain("no answer within 10 s");
    expect(calls.expired()).toBe(true);
    await expect(calls.call("c", async () => 1)).rejects.toThrow("the pass budget has ended");
  });

  test("a cancelled call that returns later is dropped and sees an aborted signal", async () => {
    const { TickCalls, TICK_CALL_DEADLINE_MS } = await lib();
    const clock = new FakeClock(0);
    const calls = new TickCalls(clock);
    const writes: string[] = [];
    let finish: (v: string) => void = () => {};
    let seen: AbortSignal | undefined;
    const late = calls
      .call("slow", async () => {
        seen = currentCallScope()?.signal;
        return await new Promise<string>((resolve) => {
          finish = resolve;
        });
      })
      .then((v) => writes.push(v))
      .catch(() => undefined);
    await until("the call started", () => seen !== undefined);
    expect(seen?.aborted).toBe(false);
    clock.advance(TICK_CALL_DEADLINE_MS);
    await late;
    expect(seen?.aborted).toBe(true);
    finish("a late answer");
    await turn();
    expect(writes).toEqual([]);
  });

  test("a cancelled stop of a real session records no exit and changes no row when the runner answers late", async () => {
    const { TickCalls, TickCallError, TICK_CALL_DEADLINE_MS } = await lib();
    const { stopSessionLocked } = await import("../../../src/sessions/lifecycle.ts");
    const clock = new FakeClock(0);
    let finish: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const runner = new StubRunner();
    runner.status_.set(REF.sessionId, "running");
    let entered = false;
    const lateStop = Object.assign(runner, {
      stop: async (s: SessionRef): Promise<Result<StopOutcome, SessionError>> => {
        entered = true;
        await gate;
        runner.status_.set(s.sessionId, "stopped");
        return ok("stopped");
      },
    });
    const life = lifeOf(clock, { runner: lateStop });
    life.store.insertSession({
      session_id: REF.sessionId,
      name: REF.name,
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: tempDir(),
      status: "running",
      started_at: 1,
    });
    const events = () => life.store.sessionEvents(REF.sessionId).map((e) => e.kind);
    const before = events();
    const bound = new TickCalls(clock).life(life);
    const stop = stopSessionLocked(REF.sessionId, bound).catch((e: unknown) => e);
    await until("the stop began", () => entered);
    clock.advance(TICK_CALL_DEADLINE_MS);
    expect(await stop).toBeInstanceOf(TickCallError);
    finish();
    await turn();
    await turn();
    expect(life.store.listSessions().map((r) => r.status)).toEqual(["running"]);
    expect(events()).toEqual(before);
  });

  test("cancelling a call cancels the calls inside it and starts none after", async () => {
    const { TickCalls, TickCallError, TICK_CALL_DEADLINE_MS } = await lib();
    const clock = new FakeClock(0);
    const calls = new TickCalls(clock);
    const inner: { signal?: AbortSignal | undefined } = {};
    const outer = calls
      .call("outer", async () => {
        const first = calls.call("inner", async () => {
          inner.signal = currentCallScope()?.signal;
          return await never();
        });
        first.catch(() => undefined);
        return await never();
      })
      .catch((e: unknown) => e);
    await until("the inner call began", () => inner.signal !== undefined);
    expect(inner.signal?.aborted).toBe(false);
    clock.advance(TICK_CALL_DEADLINE_MS);
    expect(await outer).toBeInstanceOf(TickCallError);
    expect(inner.signal?.aborted).toBe(true);
  });

  test("a call made by work of a cancelled call is refused", async () => {
    const { TickCalls, TickCallError, TICK_CALL_DEADLINE_MS } = await lib();
    const clock = new FakeClock(0);
    const calls = new TickCalls(clock);
    let proceed: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      proceed = resolve;
    });
    let later: unknown = "not run";
    const outer = calls
      .call("outer", async () => {
        await gate;
        later = await calls.call("after", async () => "ran").catch((e: unknown) => e);
      })
      .catch((e: unknown) => e);
    await turn();
    clock.advance(TICK_CALL_DEADLINE_MS);
    expect(await outer).toBeInstanceOf(TickCallError);
    proceed();
    await until("the late work ended", () => later !== "not run");
    expect(later).toBeInstanceOf(TickCallError);
    expect(messageOf(later)).toContain("was cancelled");
  });

  test("every runner method, runnerFor, the wake and the refresh run in a call scope", async () => {
    const { TickCalls } = await lib();
    const clock = new FakeClock(0);
    const calls = new TickCalls(clock);
    const scoped = new Map<string, boolean>();
    const life = lifeOf(clock, {
      runner: scopeNoting(scoped, "runner"),
      runnerFor: () => scopeNoting(scoped, "remote"),
      ensure: async () => {
        scoped.set("ensure", currentCallScope() !== undefined);
        return ok(undefined);
      },
      refreshCard: async () => {
        scoped.set("refreshCard", currentCallScope() !== undefined);
        return null;
      },
    });
    const bound = calls.life(life);
    const remote = bound.runnerFor?.("m1");
    expect(remote).toBeDefined();
    for (const [name, target] of [
      ["runner", bound.runner],
      ["remote", remote],
    ]) {
      for (const m of METHOD_NAMES) {
        await Reflect.get(target ?? {}, m)(REF, 40, {});
        expect(scoped.get(`${name}.${m}`)).toBe(true);
      }
    }
    await bound.ensure?.("m1");
    life.store.insertSession({
      session_id: REF.sessionId,
      name: REF.name,
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: "h",
      cwd: tempDir(),
      status: "running",
      started_at: 1,
    });
    const row = life.store.listSessions()[0];
    if (row === undefined) throw new Error("no row");
    await bound.refreshCard?.(row);
    expect(scoped.get("ensure")).toBe(true);
    expect(scoped.get("refreshCard")).toBe(true);
    // The raw runner has no scope, so the checks above can fail.
    await life.runner.detach([]);
    expect(scoped.get("runner.detach")).toBe(false);
  });

  test("a hung runner method is cut and does not block the next", async () => {
    const { TickCalls, TickCallError, TICK_CALL_DEADLINE_MS } = await lib();
    const clock = new FakeClock(0);
    const calls = new TickCalls(clock);
    const bound = calls.runner(new HungStop());
    const stop = bound.stop(REF).catch((e: unknown) => e);
    clock.advance(TICK_CALL_DEADLINE_MS);
    expect(await stop).toBeInstanceOf(TickCallError);
    expect((await bound.status(REF)).ok).toBe(true);
  });
});

test("bounded runner accepts frozen own methods and keeps the original receiver", async () => {
  const { TickCalls } = await lib();
  const clock = new FakeClock(0);
  const runner = new StubRunner();
  Object.defineProperty(runner, "status", {
    value: async function (this: StubRunner) {
      expect(this).toBe(runner);
      expect(currentCallScope()).toBeDefined();
      return ok("running");
    },
  });
  Object.freeze(runner);
  const bounded = new TickCalls(clock).runner(runner);
  expect(await bounded.status(REF)).toEqual(ok("running"));
  expect(Reflect.get(bounded, "status_")).toBe(runner.status_);
});

test("bounded tick seams preserve the worker verify-live read and its deadline", async () => {
  const { TickCalls, TickCallError, TICK_CALL_DEADLINE_MS } = await lib();
  const clock = new FakeClock(0);
  const calls = new TickCalls(clock);
  const command = async () => ({ exitCode: 0, stdout: "", stderr: "" });
  const seen: string[] = [];
  const worker = {
    live: async () => {
      throw new Error("unused live");
    },
    stopUnit: async () => {
      throw new Error("unused stop");
    },
    verifyLive: async (alias: string, card: string) => {
      expect(currentCallScope()).toBeDefined();
      seen.push(`${alias}:${card}`);
      if (card === "A-2") return never();
      const reply: { result: "live"; running: boolean } = { result: "live", running: true };
      return ok(reply);
    },
  };
  const bound = calls.seams({ worker, scan: command, raiseCap: command, spawn: command }).worker;
  expect(bound.verifyLive).toBeDefined();
  if (bound.verifyLive === undefined) throw new Error("verify-live was dropped");
  expect(await bound.verifyLive("vm", "A-1")).toEqual(ok({ result: "live", running: true }));
  const pending = bound.verifyLive("vm", "A-2").catch((e: unknown) => e);
  await until("verify-live started", () => seen.length === 2);
  clock.advance(TICK_CALL_DEADLINE_MS);
  expect(await pending).toBeInstanceOf(TickCallError);
  expect(seen).toEqual(["vm:A-1", "vm:A-2"]);
});
