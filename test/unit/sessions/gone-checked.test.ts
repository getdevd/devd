import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type LifecycleDeps, refreshSessions } from "../../../src/sessions/lifecycle.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;
const NOW = 100 * HOUR;
const sid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const unexpected = async (): Promise<never> => {
  throw new Error("not scripted");
};

/** Lets queued continuations run, after a test resolved a late answer. */
async function drain(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

const hang = (signal?: AbortSignal) =>
  new Promise<Awaited<ReturnType<SessionRunner["status"]>>>((resolve) =>
    signal?.addEventListener("abort", () => resolve(err({ kind: "status-failed", detail: "t" }))),
  );

function setup() {
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const calls: string[] = [];
  const script: {
    status: (id: string, signal?: AbortSignal) => ReturnType<SessionRunner["status"]>;
  } = {
    status: async () => ok("stopped"),
  };
  const runner: SessionRunner = {
    start: unexpected,
    usage: async () => ok(null),
    buckets: async () => ok(null),
    idle: unexpected,
    pane: unexpected,
    sendKeys: unexpected,
    activity: unexpected,
    machineSessions: unexpected,
    outsideWork: unexpected,
    detach: unexpected,
    once: unexpected,
    stop: async () => ok("stopped"),
    resume: async () => ok(undefined),
    status: async (ref, opts) => {
      calls.push(ref.sessionId);
      return script.status(ref.sessionId, opts?.signal);
    },
  };
  const deps: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 }, w1: { slots: 4, ssh: { host: "h", user: "u", key: "/k" } } },
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
  };
  store.setMachinePower({ machine: "w1", state: "running", changed_at: 1, idle_polls: 0 });
  const add = (n: number): string => {
    const id = sid(n);
    store.insertSession({
      session_id: id,
      name: `eng:A-${n}`,
      role: "engineer",
      card_id: `A-${n}`,
      project: "p1",
      machine: "w1",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "running",
      started_at: NOW - 10 * HOUR,
    });
    store.recordSessionExit(id, "done");
    store.appendEvent("card.done", { card: `A-${n}`, session: id });
    return id;
  };
  const markers = () => store.eventsOfKind("session.gone-checked").map((e) => e.data.session);
  /** Waits until the runner has been asked `n` times in this run, so its status is pending. */
  const asked = async (n: number): Promise<void> => {
    for (let turn = 0; calls.length < n; turn++) {
      if (turn >= 1000) throw new Error(`the runner was asked ${calls.length} times, not ${n}`);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  };
  const run = async () => {
    calls.length = 0;
    const res = await refreshSessions(deps);
    if (!res.ok) throw new Error(res.error.kind);
    return res.value.warnings.filter((w) => w.includes("w1"));
  };
  return { clock, store, deps, script, calls, add, markers, run, asked };
}

describe("reconcileGone: a row found not running is not asked again", () => {
  test("three rows are asked once, then skipped", async () => {
    const t = setup();
    for (const n of [1, 2, 3]) t.add(n);
    await t.run();
    expect(t.calls).toHaveLength(3);
    expect(t.markers()).toHaveLength(3);
    expect(await t.run()).toEqual([]);
    expect(t.calls).toHaveLength(0);
  });

  test("a row that never answers is asked again and warns once", async () => {
    const t = setup();
    const a = t.add(1);
    const b = t.add(2);
    t.script.status = (id, signal) => (id === a ? Promise.resolve(ok("stopped")) : hang(signal));
    const first = t.run();
    await t.asked(2);
    t.clock.advance(10_000);
    await first;
    expect(t.markers()).toEqual([a]);
    const second = t.run();
    await t.asked(1);
    t.clock.advance(10_000);
    const warnings = await second;
    expect(t.calls).toEqual([b]);
    expect(warnings).toHaveLength(1);
  });

  test("a running row gets no marker and is asked again", async () => {
    const t = setup();
    t.add(1);
    t.script.status = async () => ok("running");
    await t.run();
    expect(t.markers()).toEqual([]);
    await t.run();
    expect(t.calls).toHaveLength(1);
  });

  test("a resume after a marker makes the row a candidate again", async () => {
    const t = setup();
    const id = t.add(1);
    await t.run();
    expect(t.markers()).toEqual([id]);
    t.clock.advance(1000);
    expect(t.store.markSessionResumed(id)).toBe(true);
    t.store.recordSessionExit(id, "done");
    await t.run();
    expect(t.calls).toEqual([id]);
  });

  test("forty rows are cleared five per run when the budget ends after five answers", async () => {
    const t = setup();
    for (let n = 1; n <= 40; n++) t.add(n);
    // The budget ends right after the fifth answer of a run has been recorded.
    const append = t.store.appendEvent.bind(t.store);
    t.store.appendEvent = (...args) => {
      const res = append(...args);
      if (args[0] === "session.gone-checked" && t.markers().length % 5 === 0)
        t.clock.advance(10_000);
      return res;
    };
    for (let r = 1; r <= 8; r++) {
      await t.run();
      expect(t.calls).toHaveLength(5);
      expect(t.markers()).toHaveLength(5 * r);
    }
    await t.run();
    expect(t.calls).toHaveLength(0);
  });

  test("no session row is deleted", async () => {
    const t = setup();
    for (const n of [1, 2, 3]) t.add(n);
    const before = t.store.listSessions().map((r) => r.session_id);
    await t.run();
    expect(t.store.listSessions().map((r) => r.session_id)).toEqual(before);
  });

  test("a status error leaves no marker and is asked again", async () => {
    const t = setup();
    t.add(1);
    t.script.status = async () => err({ kind: "status-failed", detail: "no route" });
    await t.run();
    expect(t.markers()).toEqual([]);
    await t.run();
    expect(t.calls).toHaveLength(1);
  });

  test("an answer after the budget leaves no marker", async () => {
    const t = setup();
    const id = t.add(1);
    let answer: (v: Awaited<ReturnType<SessionRunner["status"]>>) => void = () => {};
    t.script.status = () => new Promise((resolve) => (answer = resolve));
    const first = t.run();
    await t.asked(1);
    t.clock.advance(10_000);
    answer(ok("stopped"));
    await first;
    await drain();
    expect(t.markers()).toEqual([]);
    t.script.status = async () => ok("stopped");
    await t.run();
    expect(t.calls).toEqual([id]);
  });

  test("a marker on one row does not hide another", async () => {
    const t = setup();
    const a = t.add(1);
    const b = t.add(2);
    t.store.appendEvent("session.gone-checked", { session: a, machine: "w1", card: "A-1" });
    await t.run();
    expect(t.calls).toEqual([b]);
  });

  test("a resume during a check hides nothing", async () => {
    const t = setup();
    const id = t.add(1);
    let answer: (v: Awaited<ReturnType<SessionRunner["status"]>>) => void = () => {};
    t.script.status = () => new Promise((resolve) => (answer = resolve));
    const first = t.run();
    await t.asked(1);
    t.clock.advance(1000);
    expect(t.store.markSessionResumed(id)).toBe(true);
    answer(ok("stopped"));
    await first;
    expect(t.markers()).toEqual([]);
    t.store.recordSessionExit(id, "done");
    t.script.status = async () => ok("stopped");
    await t.run();
    expect(t.calls).toEqual([id]);
  });
});
