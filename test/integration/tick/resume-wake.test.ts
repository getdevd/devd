/** The tick resume path starts a stopped machine before it resumes the Engineer. */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig, type ProviderConfig } from "../../../src/core/config.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { newTally, type TickCtx, tickProject } from "../../../src/tick/pass.ts";
import type { CommandResult } from "../../../src/tick/types.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { withDeadline } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-0000000000b1";
const GCE: ProviderConfig = {
  kind: "gce",
  project: "p",
  zone: "z",
  instance: "w1",
  account: "a",
};
const SCAN_ROW = { card_id: "A-1", machine: "w1", attention: "gone", exit_reason: null };

/** A promise the test settles itself. */
function gate() {
  let open: () => void = () => {};
  let fail: (e: Error) => void = () => {};
  const wait = new Promise<void>((resolve, reject) => {
    open = resolve;
    fail = reject;
  });
  // A wait nobody reads must not surface as an unhandled rejection.
  wait.catch(() => {});
  return { wait, open: () => open(), fail: (e: Error) => fail(e) };
}

/** A config file with one project and no tracker connection. */
function configOf(): TickCtx["config"] {
  const path = join(tempDir(), "config.json");
  writeFileSync(
    path,
    JSON.stringify({
      projects: { p: { repo: "/r/o/p" } },
      watchdog: { minutes: 0, idle_minutes: 0 },
    }),
  );
  const loaded = loadConfig(path);
  if (!loaded.ok) throw new Error("config");
  return loaded.value;
}

function rig(power: "stopped" | "running", rebase = false) {
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  insertOpen(store, {
    session_id: ID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "w1",
    runtime: "fake",
    handle: "h",
    cwd: "/wt",
    status: "running",
    started_at: 1_000,
  });
  store.recordSessionExit(ID, null);
  store.setMachinePower({ machine: "w1", state: power, changed_at: clock.now(), idle_polls: 0 });
  if (rebase) {
    store.appendEvent("ship.call", {
      card: "A-1",
      outcome: "refused",
      reason: "rebase-conflict: x",
    });
    store.appendEvent("card.blocked", { card: "A-1", session: ID, reason: "conflict" });
  }
  const order: string[] = [];
  class OrderedRunner extends FakeSessionRunner {
    override async resume(...a: Parameters<FakeSessionRunner["resume"]>) {
      order.push("resume");
      return super.resume(...a);
    }
  }
  const runner = new OrderedRunner(async () => ({ code: 0, out: "", err: "" }));
  const started = gate();
  const released: string[] = [];
  const hold: { wake: Promise<void> } = { wake: Promise.resolve() };
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 }, w1: { slots: 2, provider: GCE } },
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
    ensure: async (alias): Promise<Result<void, string>> => {
      order.push(`wake:${alias}`);
      started.open();
      try {
        await hold.wake;
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
      order.push("woken");
      return ok(undefined);
    },
  };
  const ctx: TickCtx = {
    config: configOf(),
    tracker: () => {
      throw new Error("no tracker");
    },
    unlocked: async (body) => {
      released.push("unlocked");
      return body();
    },
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: {},
    seams: {
      scan: async (): Promise<CommandResult> => ({
        exitCode: 0,
        stdout: JSON.stringify({
          rows: [
            rebase
              ? { card_id: "A-1", machine: "w1", attention: "blocked", blocked_reason: "conflict" }
              : SCAN_ROW,
          ],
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
  const errors = () => store.eventsOfKind("tick.error").map((e) => e.data);
  return { ctx, started, order, hold, runner, errors, released, store, clock };
}

/** At most 1 s per wait; the longest chain of two waits stays under the 3 s budget. */
const within = <T>(name: string, p: Promise<T>) => withDeadline(name, p, 1000);

const run = async (ctx: TickCtx) => {
  const rules = await import("../../../src/tick/rules.ts");
  return rules.produceRules("p", ctx);
};

describe("tick resumeStep wakes the machine", () => {
  test("a stopped project TL holds crash recovery before and after a machine wake", async () => {
    for (const stopDuringWake of [false, true]) {
      const r = rig("stopped");
      const stopTl = () => {
        insertOpen(r.store, {
          session_id: "tl",
          name: "tl:p",
          role: "tl",
          card_id: null,
          project: "p",
          machine: "hq",
          runtime: "fake",
          handle: "tl",
          cwd: "/wt",
          status: "running",
          started_at: 2_000,
        });
        r.store.recordSessionExit("tl", "stop");
      };
      if (!stopDuringWake) stopTl();
      const g = gate();
      r.hold.wake = g.wait;
      const pass = run(r.ctx);
      if (stopDuringWake) {
        await within("the wake", Promise.race([r.started.wait, pass]));
        expect(r.order).toEqual(["wake:w1"]);
        expect(r.released).toEqual(["unlocked"]);
        stopTl();
      }
      g.open();
      await within("the tick pass", pass);
      expect(r.runner.resumes).toHaveLength(0);
      if (!stopDuringWake) expect(r.order).toEqual([]);
    }
  });

  test("rebase recovery is held by a stopped TL and resumes without the hold", async () => {
    for (const stopped of [true, false]) {
      const r = rig("running", true);
      if (stopped) {
        insertOpen(r.store, {
          session_id: "tl",
          name: "tl:p",
          role: "tl",
          card_id: null,
          project: "p",
          machine: "hq",
          runtime: "fake",
          handle: "tl",
          cwd: "/wt",
          status: "running",
          started_at: 2000,
        });
        r.store.recordSessionExit("tl", "stop");
      }
      await run(r.ctx);
      expect(r.runner.resumes).toHaveLength(stopped ? 0 : 1);
      expect(r.order).toEqual(stopped ? [] : ["wake:w1", "woken", "resume"]);
    }
  });

  test("a stop in another project does not hold recovery", async () => {
    const r = rig("running");
    insertOpen(r.store, {
      session_id: "other-tl",
      name: "tl:other",
      role: "tl",
      card_id: null,
      project: "other",
      machine: "hq",
      runtime: "fake",
      handle: "tl",
      cwd: "/wt",
      status: "running",
      started_at: 2_000,
    });
    r.store.recordSessionExit("other-tl", "stop");
    await run(r.ctx);
    expect(r.runner.resumes).toHaveLength(1);
  });

  test("a stopped machine is woken before the resume, and the resume waits for the wake", async () => {
    const r = rig("stopped");
    const g = gate();
    r.hold.wake = g.wait;
    const pass = run(r.ctx);
    try {
      await within("the wake", Promise.race([r.started.wait, pass]));
      expect(r.order).toEqual(["wake:w1"]);
      expect(r.runner.resumes).toHaveLength(0);
    } finally {
      g.open();
      await within("the tick pass", pass);
    }
    expect(r.order).toEqual(["wake:w1", "woken", "resume"]);
    expect(r.runner.resumes).toHaveLength(1);
    expect(r.errors()).toEqual([]);
    expect(r.released).toEqual(["unlocked"]);
  });

  test("a running machine is woken for, then the session resumes as before", async () => {
    const r = rig("running");
    await run(r.ctx);
    expect(r.order).toEqual(["wake:w1", "woken", "resume"]);
    expect(r.runner.resumes).toHaveLength(1);
    expect(r.released).toEqual(["unlocked"]);
    expect(r.errors()).toEqual([]);
  });

  test("a rejected wake starts no resume and records one tick.error", async () => {
    const r = rig("stopped");
    const g = gate();
    r.hold.wake = g.wait;
    const pass = run(r.ctx);
    try {
      await within("the wake", Promise.race([r.started.wait, pass]));
    } finally {
      // The pass waits on nothing but this gate, so settling the gate settles the pass.
      g.fail(new Error("cloud said no"));
    }
    await within("the tick pass", pass);
    expect(r.order).toEqual(["wake:w1"]);
    expect(r.runner.resumes).toHaveLength(0);
    const errors = r.errors();
    expect(errors).toHaveLength(1);
    expect(errors[0]?.card).toBe("A-1");
    expect(String(errors[0]?.error)).toContain("cloud said no");
    expect(r.ctx.failed).toBe(true);
  });

  /** Two running Engineers fill both slots of w1. */
  const fillSlots = (r: ReturnType<typeof rig>) => {
    for (const n of [1, 2])
      insertOpen(r.store, {
        session_id: `00000000-0000-4000-8000-0000000000c${n}`,
        name: `eng:B-${n}`,
        role: "engineer",
        card_id: `B-${n}`,
        project: "p",
        machine: "w1",
        runtime: "fake",
        handle: `b${n}`,
        cwd: `/wt${n}`,
        status: "running",
        started_at: 3_000 + n,
      });
  };
  const deferrals = (r: ReturnType<typeof rig>) =>
    r.store
      .eventsOfKind("tick.deferral")
      .map((e) => e.data)
      .filter((d) => d.card === "A-1" && d.stage === "resume");

  test("a resume refused only for full slots is a deferral, not an error", async () => {
    const r = rig("running");
    fillSlots(r);
    await run(r.ctx);
    expect(r.runner.resumes).toHaveLength(0);
    expect(deferrals(r)).toHaveLength(1);
    expect(r.errors()).toEqual([]);
    expect(r.ctx.tally.errors).toBe(0);
  });

  test("three passes with full slots record no tick.error", async () => {
    const rules = await import("../../../src/tick/rules.ts");
    const r = rig("running");
    fillSlots(r);
    for (let i = 1; i <= 3; i++) {
      await tickProject("p", r.ctx, rules.produceRules);
      expect(deferrals(r)).toHaveLength(i);
      // Pass the resume backoff, so the next pass tries the resume again.
      r.clock.advance(600_000);
    }
    expect(r.errors()).toEqual([]);
    expect(r.ctx.failed).toBe(false);
  });

  test("a resume refused for another reason is still a tick.error", async () => {
    const r = rig("running");
    r.store.setMachinePower({
      machine: "w1",
      state: "stopping",
      changed_at: r.ctx.life.clock.now(),
      idle_polls: 0,
    });
    await run(r.ctx);
    expect(r.errors()).toHaveLength(1);
    expect(deferrals(r)).toHaveLength(0);
  });
});
