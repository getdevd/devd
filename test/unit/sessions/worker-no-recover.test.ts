import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../../src/cli/router.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import {
  type LifecycleDeps,
  recoverFor,
  refreshSessions,
} from "../../../src/sessions/lifecycle.ts";
import type { SessionRef } from "../../../src/sessions/runner.ts";
import { sessionsLock } from "../../../src/sessions/spawn.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;

/** Lets queued work (the detached call, its store and file reads) run for a while. */
async function nap(): Promise<void> {
  for (let i = 0; i < 40; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}
const USAGE = {
  input_tokens: 11,
  cache_read_tokens: 22,
  cache_creation_tokens: 33,
  output_tokens: 44,
};

/** A stub runner that records the activity and usage reads, with a quiet pane. */
class SpyRunner extends StubRunner {
  readonly activityReads: string[] = [];
  readonly usageReads: string[] = [];
  override async activity(s: SessionRef) {
    this.activityReads.push(s.sessionId);
    return ok({ quiet_s: 3600, tool_running: false });
  }
  override async usage(s: SessionRef) {
    this.usageReads.push(s.sessionId);
    return ok(USAGE);
  }
}

function setup(remoteA = false) {
  const dir = tempDir("devd-worker-no-recover-");
  const clock = new FakeClock(10 * HOUR);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const runner = new SpyRunner();
  const w1 = new SpyRunner();
  const deps: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => w1,
    machines: { hq: { slots: 4 }, w1: { slots: 4 } },
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: join(dir, "roles"),
  };
  const add = (name: string, over: Partial<NewSession> = {}) => {
    const card = name.slice(4);
    const cwd = join(dir, card);
    mkdirSync(cwd, { recursive: true });
    const id = `id-${card}`;
    insertOpen(store, {
      session_id: id,
      name,
      role: "engineer",
      card_id: card,
      project: "p1",
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd,
      status: "gone",
      started_at: 9 * HOUR,
      ...over,
    });
    return id;
  };
  // Fixture F.
  const machine = remoteA ? "w1" : "hq";
  const a = add("eng:A-1", { machine });
  const b = add("eng:B-1", { machine });
  const c = add("tl:p1", { role: "tl", card_id: null });
  const d = add("eng:D-1", { status: "running" });
  runner.status_.set(d, "running");
  store.addMessage({
    kind: "owner-line",
    type: "message",
    from: "owner",
    to: "eng:B-1",
    text: "go",
  });
  store.addMessage({
    kind: "owner-line",
    type: "message",
    from: "owner",
    to: "eng:D-1",
    text: "wake",
  });
  clock.advance(10 * 60_000);
  // C already had one crash resume, so recovery would store a crash tell.
  store.recordAutoResume(c, "crash");
  const events = (kind: string) => store.listEvents().filter((e) => e.kind === kind);
  return { dir, store, runner, w1, deps, add, clock, ids: { a, b, c, d }, events };
}

async function tick(t: ReturnType<typeof setup>) {
  const cli = depsFor(
    { home: t.dir, clock: t.clock },
    () => {},
    () => {},
  );
  return tickPass({ ...cli, runner: () => t.runner }, {}, t.deps, main);
}

describe("refreshSessions on fixture F", () => {
  test("refresh observes only; the next tick recovers messages and reports the TL crash", async () => {
    const t = setup();
    await refreshSessions(t.deps);
    expect(t.runner.resumes).toEqual([]);
    expect(t.events("session.crash-told")).toEqual([]);
    await tick(t);
    expect(t.runner.resumes.sort()).toEqual([t.ids.b, t.ids.d].sort());
    expect(t.store.getSession(t.ids.a)?.auto_resumes).toBe(0);
    expect(t.store.getSession(t.ids.b)?.auto_resumes).toBe(1);
    expect(t.events("session.crash-told")).toHaveLength(1);
    expect(t.runner.activityReads).toContain(t.ids.d);
    expect(t.store.lastWakeAt(t.ids.d)).not.toBeNull();
  });

  test("remote rows resume through the machine's runner on tick", async () => {
    const t = setup(true);
    await refreshSessions(t.deps);
    expect(t.w1.resumes).toEqual([]);
    await tick(t);
    expect(t.w1.resumes).toEqual([t.ids.b]);
    expect(t.runner.resumes).not.toContain(t.ids.a);
    expect(t.runner.resumes).not.toContain(t.ids.b);
    expect(t.runner.activityReads).toContain(t.ids.d);
  });

  test("with recoverSessions false no runner resumes, tells or wakes", async () => {
    for (const remote of [false, true]) {
      const t = setup(remote);
      const spy = spyOn(t.store, "listSessions");
      const res = await refreshSessions({ ...t.deps, recoverSessions: false });
      expect(res.ok).toBe(true);
      // Only the usage retry loop and the returned rows read the sessions; recovery reads none.
      expect(spy.mock.calls).toHaveLength(2);
      expect(t.runner.resumes).toEqual([]);
      expect(t.w1.resumes).toEqual([]);
      expect(t.store.getSession(t.ids.a)?.auto_resumes).toBe(0);
      expect(t.store.getSession(t.ids.b)?.auto_resumes).toBe(0);
      expect(t.events("session.auto-resume")).toHaveLength(1); // the seeded one for C
      expect(t.events("session.crash-told")).toEqual([]);
      expect(t.runner.activityReads).toEqual([]);
      expect(t.store.lastWakeAt(t.ids.d)).toBeNull();
      expect(t.store.pendingMessages(["eng:B-1"])).toHaveLength(1);
      expect(t.store.getSession(t.ids.a)?.status).toBe("gone");
      expect(t.store.getSession(t.ids.b)?.status).toBe("gone");
    }
  });

  test("the status and usage maintenance still runs; an old start stops no Engineer", async () => {
    const t = setup();
    const ended = t.add("eng:E-1", { status: "running" });
    const old = t.add("eng:F-1", { status: "running", started_at: 1_000 });
    t.runner.status_.set(old, "running");
    t.runner.status_.set(t.ids.d, "running");
    const unread = t.add("eng:G-1");
    await refreshSessions({ ...t.deps, recoverSessions: false });
    expect(t.store.getSession(ended)).toMatchObject({ status: "gone", exit_reason: null });
    expect(t.store.getSession(old)).toMatchObject({ status: "running", exit_reason: null });
    // A running row's usage is read and stored.
    expect(t.runner.usageReads.filter((id) => id === t.ids.d)).toHaveLength(1);
    expect(t.store.getSession(t.ids.d)).toMatchObject({ input_tokens: 11, output_tokens: 44 });
    // A gone row with no final usage is read again.
    expect(t.runner.usageReads).toContain(unread);
    expect(t.store.getSession(unread)?.final_usage_at).not.toBeNull();
    expect(t.runner.resumes).toEqual([]);
  });
});

describe("clearBlocks on a worker", () => {
  function blocked() {
    const t = setup();
    const id = t.add("eng:H-1", { status: "running" });
    t.store.recordSessionExit(id, "blocked");
    t.store.appendEvent("review.refused", { card: "H-1", reason: "cap-reached" });
    t.store.appendEvent("card.blocked", { card: "H-1", session: id, reason: "cap" });
    return { t, id };
  }

  test("control: the flag absent does not clear the block either; tick owns it", async () => {
    const { t, id } = blocked();
    await refreshSessions(t.deps);
    expect(t.runner.resumes).not.toContain(id);
    expect(t.store.reviewBudget("H-1").cap_raised_at).toBeNull();
    expect(t.events("review.cap-raised")).toEqual([]);
  });

  test("recoverSessions false leaves the block, the cap and the TL alone", async () => {
    const { t, id } = blocked();
    const before = t.store.messagesOf(["tl:p1"]);
    await refreshSessions({ ...t.deps, recoverSessions: false });
    expect(t.store.messagesOf(["tl:p1"])).toEqual(before);
    expect(t.runner.resumes).not.toContain(id);
    expect(t.store.reviewBudget("H-1").cap_raised_at).toBeNull();
    expect(t.events("review.cap-raised")).toEqual([]);
  });
});

describe("recoverFor on a worker", () => {
  test("returns at once under a held lock; the flag absent warns", async () => {
    const t = setup();
    const lock = await sessionsLock(t.deps);
    if (!lock.ok) throw new Error(lock.error);
    try {
      expect(await recoverFor("eng:A-1", { ...t.deps, recoverSessions: false }, {})).toEqual([]);
      const held = await recoverFor("eng:A-1", t.deps, {});
      expect(held[0]).toContain("not resumed: another devd session command is running");
    } finally {
      lock.value.release();
    }
    expect(t.runner.resumes).toEqual([]);
  });
});

describe("refreshSessions reports the workers that answered", () => {
  test("a worker whose running session answers is in it; a stopped and a silent worker are not", async () => {
    const t = setup();
    class Silent extends SpyRunner {
      override status(): ReturnType<SpyRunner["status"]> {
        return new Promise(() => {});
      }
    }
    const silent = new Silent();
    const w = t.add("eng:W-1", { machine: "w1", status: "running" });
    t.w1.status_.set(w, "running");
    t.add("eng:X-1", { machine: "w2" });
    t.add("eng:Y-1", { machine: "w3", status: "running" });
    const slots = { slots: 4 };
    const pending = refreshSessions({
      ...t.deps,
      machines: { hq: slots, w1: slots, w2: slots, w3: slots },
      runnerFor: (machine) => (machine === "w3" ? silent : t.w1),
    });
    // The silent worker waits on the fake clock; move it past the machine deadline.
    for (let i = 0; i < 12; i++) {
      await nap();
      t.clock.advance(1000);
    }
    const res = await pending;
    if (!res.ok) throw new Error(res.error.kind);
    expect(res.value.answered).toEqual(["w1"]);
    expect(res.value.warnings.some((x) => x.includes("machine w3 did not answer"))).toBe(true);
  });
});
