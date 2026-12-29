/** A resume that fails with "worktree missing" is capped at three tries, shared by tick and `devd resume`. */

import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type LifecycleDeps, recoverFor, resumeSession } from "../../../src/sessions/lifecycle.ts";
import type {
  SessionError,
  SessionRef,
  SessionRunner,
  SessionSpec,
} from "../../../src/sessions/runner.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-0000000000d1";
const START = 1_800_000_000_000;

class ResumeRunner implements SessionRunner {
  resumes = 0;
  fail: string | null = null;
  async resume(): Promise<Result<void, SessionError>> {
    this.resumes++;
    return this.fail === null ? ok(undefined) : err({ kind: "resume-failed", detail: this.fail });
  }
  pane = async (): Promise<never> => {
    throw new Error("unexpected call");
  };
  activity = this.pane;
  start = this.pane;
  stop = this.pane;
  status = this.pane;
  usage = this.pane;
  buckets = this.pane;
  idle = this.pane;
  machineSessions = this.pane;
  outsideWork = this.pane;
  detach = this.pane;
  once = this.pane;
  sendKeys = this.pane;
}

/** One gone session whose worktree path does not exist; `open` makes a new store object over the same database. */
function world() {
  const dir = tempDir();
  const dbPath = join(dir, "d.db");
  const cwd = join(dir, "wt");
  const configPath = join(dir, "config.json");
  writeFileSync(configPath, JSON.stringify({ projects: { p: { repo: "/r/o/p" } } }));
  const loaded = loadConfig(configPath);
  if (!loaded.ok) throw new Error("config");
  const runner = new ResumeRunner();
  const clock = new FakeClock(START);

  const open = () => {
    const opened = Store.open(dbPath, clock);
    if (!opened.ok) throw new Error("store");
    const store = opened.value;
    // A base without the count fails here, by assertion, not by a missing method.
    expect(typeof store.worktreeMissingCount).toBe("function");
    if (store.getSession(ID) === null) {
      insertOpen(store, {
        session_id: ID,
        name: "eng:A-1",
        role: "engineer",
        card_id: "A-1",
        project: "p",
        machine: "hq",
        runtime: "fake",
        handle: "h",
        cwd,
        status: "running",
        started_at: START,
      });
      store.recordSessionExit(ID, null);
    }
    const life: LifecycleDeps = {
      store,
      runner,
      runnerFor: () => runner,
      machines: { hq: { slots: 4 } },
      clock,
      lockDir: join(dir, "locks"),
      rolesDir: tempDir(),
      ensure: async () => ({ ok: true, value: undefined }),
    };
    const ctx: TickCtx = {
      config: loaded.value,
      tracker: () => {
        throw new Error("no tracker");
      },
      unlocked: async (body) => body(),
      lockLost: null,
      store,
      life,
      version: "0.0.0",
      env: {},
      seams: {
        scan: async () => ({
          exitCode: 0,
          stdout: JSON.stringify({
            rows: [{ card_id: "A-1", machine: "hq", attention: "gone", exit_reason: null }],
          }),
          stderr: "",
        }),
        raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        worker: {
          live: async () => {
            throw new Error("no worker");
          },
          stopUnit: async () => {
            throw new Error("no worker");
          },
        },
      },
      escalation: { to: [], afterTicks: 1 },
      tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      tally: newTally(),
      resumed: { landed: false },
      failed: false,
    };
    const poll = async () => {
      // Past the resume backoff of the refusal before.
      clock.advance(31 * 60_000);
      const rules = await import("../../../src/tick/rules.ts");
      await rules.produceRules("p", ctx);
    };
    const manual = () =>
      resumeSession({ session: ID, message: undefined, env: {}, exact: true }, life);
    const seen = () => ({
      missing: store.worktreeMissingCount(ID),
      gaveUp: store.eventsOfKind("resume.gave-up").length,
      tells: store.messagesOf(["em"]).length,
      errors: store.eventsOfKind("tick.error").length,
    });
    return { store, poll, manual, seen };
  };
  return { open, runner, restore: () => mkdirSync(cwd) };
}

describe("resume gives up on a missing worktree", () => {
  test("three polls try the session and the fourth does not", async () => {
    const w = world();
    const s = w.open();
    for (let i = 0; i < 3; i++) await s.poll();
    expect(s.seen()).toMatchObject({ missing: 3, gaveUp: 1, errors: 1 });
    await s.poll();
    expect(s.seen()).toMatchObject({ missing: 3, gaveUp: 1, errors: 1 });
    expect(w.runner.resumes).toBe(0);
  });

  test("one event and one tell, also over a new store object and more polls", async () => {
    const w = world();
    const first = w.open();
    for (let i = 0; i < 4; i++) await first.poll();
    const again = w.open();
    expect(again.store.resumeGaveUp(ID)).toBe(true);
    for (let i = 0; i < 3; i++) await again.poll();
    expect(again.seen()).toEqual({ missing: 3, gaveUp: 1, tells: 1, errors: 1 });
    const event = again.store.eventsOfKind("resume.gave-up")[0];
    expect(event?.data.session).toBe(ID);
    expect(String(event?.data.reason)).toContain("missing");
    expect(again.store.messagesOf(["em"])[0]?.text).toContain("eng:A-1");
  });

  test("a resume that fails for another reason is not counted", async () => {
    const w = world();
    w.restore();
    w.runner.fail = "boom";
    const s = w.open();
    for (let i = 0; i < 4; i++) await s.poll();
    // The tick stops after 3 refused resumes.
    expect(w.runner.resumes).toBe(3);
    expect(s.seen()).toMatchObject({ missing: 0, gaveUp: 0, tells: 0 });
  });

  test("a resume that succeeds clears the count", async () => {
    const w = world();
    const s = w.open();
    await s.poll();
    await s.poll();
    expect(s.seen().missing).toBe(2);
    w.restore();
    await s.poll();
    expect(w.runner.resumes).toBe(1);
    expect(s.seen()).toMatchObject({ missing: 0, gaveUp: 0 });
  });

  test("a path that exists again resumes a given-up session and restarts the count", async () => {
    const w = world();
    const first = w.open();
    for (let i = 0; i < 3; i++) await first.poll();
    w.restore();
    const s = w.open();
    await s.poll();
    expect(w.runner.resumes).toBe(1);
    expect(s.store.resumeGaveUp(ID)).toBe(false);
    expect(s.seen().missing).toBe(0);
  });

  test("a manual resume of a given-up session tries once and adds no event or tell", async () => {
    const w = world();
    const s = w.open();
    for (let i = 0; i < 3; i++) await s.poll();
    const before = s.seen();
    const res = await s.manual();
    expect(res.ok).toBe(false);
    expect(s.seen()).toEqual(before);
    await s.poll();
    expect(s.seen()).toEqual(before);
    expect(w.runner.resumes).toBe(0);
  });

  test("a manual resume of a given-up session clears the give-up when it succeeds", async () => {
    const w = world();
    const s = w.open();
    for (let i = 0; i < 3; i++) await s.poll();
    w.restore();
    const res = await s.manual();
    expect(res.ok).toBe(true);
    expect(s.store.resumeGaveUp(ID)).toBe(false);
    expect(s.seen().missing).toBe(0);
  });

  test("tick and manual failures share one count", async () => {
    const w = world();
    const s = w.open();
    await s.poll();
    await s.poll();
    expect(s.seen()).toMatchObject({ missing: 2, gaveUp: 0 });
    expect((await s.manual()).ok).toBe(false);
    expect(s.seen()).toMatchObject({ missing: 3, gaveUp: 1, tells: 1 });
    expect((await s.manual()).ok).toBe(false);
    expect(s.seen()).toMatchObject({ missing: 3, gaveUp: 1, tells: 1 });
  });

  test("a runner failure that says the worktree is missing counts in the same count", async () => {
    const w = world();
    w.restore();
    w.runner.fail = "worktree /x/wt is missing";
    const s = w.open();
    await s.poll();
    await s.poll();
    expect((await s.manual()).ok).toBe(false);
    expect(s.seen()).toMatchObject({ missing: 3, gaveUp: 1, tells: 1 });
  });

  test("a failed manual retry with the path present leaves the next poll to clear the give-up", async () => {
    const w = world();
    const s = w.open();
    for (let i = 0; i < 3; i++) await s.poll();
    w.restore();
    w.runner.fail = "worktree /x/wt is missing";
    const before = s.seen();
    expect((await s.manual()).ok).toBe(false);
    expect(s.seen()).toEqual(before);
    w.runner.fail = null;
    await s.poll();
    expect(s.store.resumeGaveUp(ID)).toBe(false);
    expect(s.seen().missing).toBe(0);
    expect(w.runner.resumes).toBe(2);
  });

  test("after a failed manual retry, a path that exists again clears the give-up on the next poll", async () => {
    const w = world();
    const s = w.open();
    for (let i = 0; i < 3; i++) await s.poll();
    expect((await s.manual()).ok).toBe(false);
    w.restore();
    await s.poll();
    expect(w.runner.resumes).toBe(1);
    expect(s.store.resumeGaveUp(ID)).toBe(false);
    expect(s.seen().missing).toBe(0);
  });
});

/** A stub runner that keeps the first message of each resume. */
class SpecRunner extends StubRunner {
  readonly firstMessages: (string | undefined)[] = [];
  override async resume(s: SessionRef, spec?: SessionSpec) {
    this.firstMessages.push(spec?.firstMessage);
    return super.resume(s);
  }
}

/** One gone Engineer (or TL) with a pending message, and a recovery pass over its address. */
function recovery(role: "engineer" | "tl", done: boolean, resumes: number) {
  const dir = tempDir();
  const clock = new FakeClock(START);
  const opened = Store.open(join(dir, "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const runner = new SpecRunner();
  const cwd = join(dir, "wt");
  mkdirSync(cwd);
  const name = role === "tl" ? "tl:p" : "eng:A-1";
  insertOpen(store, {
    session_id: ID,
    name,
    role,
    card_id: role === "tl" ? null : "A-1",
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: "h",
    cwd,
    status: "gone",
    started_at: START,
  });
  for (let i = 0; i < resumes; i++) store.recordAutoResume(ID, "message");
  if (done) {
    store.appendEvent("card.done", { card: "A-1" });
    store.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse("A-1"),
      title: "t",
      state_id: "s",
      state_name: "Done",
      url: "u",
      refreshed_at: 2,
    });
  }
  const msg = store.addMessage({
    kind: "owner-line",
    type: "message",
    from: "owner",
    to: name,
    text: "go",
  });
  const other = store.addMessage({
    kind: "owner-line",
    type: "message",
    from: "owner",
    to: "eng:B-1",
    text: "hi",
  });
  const deps: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 } },
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: join(dir, "roles"),
  };
  const poll = () => recoverFor(name, deps, {});
  const tells = () => store.messagesOf(["tl:p"]).length;
  return { store, runner, poll, tells, msg, other, name };
}

describe("recovery of a gone Engineer", () => {
  test("a Done card: pending messages are acked once, others stay, nothing resumes or warns", async () => {
    const t = recovery("engineer", true, 3);
    expect(await t.poll()).toEqual([]);
    expect(t.store.pendingMessages([t.name, ID])).toEqual([]);
    expect(t.store.pendingMessages(["eng:B-1"])).toHaveLength(1);
    expect(t.runner.resumes).toEqual([]);
    expect(t.tells()).toBe(0);
    const events = t.store.listEvents().length;
    expect(await t.poll()).toEqual([]);
    expect(t.store.listEvents().length).toBe(events);
  });

  test("a Done card below the cap does not resume either", async () => {
    const t = recovery("engineer", true, 0);
    expect(await t.poll()).toEqual([]);
    expect(t.runner.resumes).toEqual([]);
  });

  test("an In Progress card at the cap warns and tells the TL once", async () => {
    const t = recovery("engineer", false, 3);
    const first = await t.poll();
    expect(first.join("\n")).toContain("the limit");
    expect(t.tells()).toBe(1);
    expect((await t.poll()).join("\n")).toContain("the limit");
    expect(t.tells()).toBe(1);
    expect(t.runner.resumes).toEqual([]);
  });

  test("an In Progress card below the cap resumes and delivers the message", async () => {
    const t = recovery("engineer", false, 1);
    expect(await t.poll()).toEqual([]);
    expect(t.runner.resumes).toEqual([ID]);
    expect(t.runner.firstMessages.join("\n")).toContain("go");
  });

  test("a gone TL with a pending message still resumes", async () => {
    const t = recovery("tl", false, 0);
    await t.poll();
    expect(t.runner.resumes).toEqual([ID]);
  });
});
