import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { finishProject, newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SEC = 1000;

/** A pass whose slow fake reads used up the rows share; the escalation posts through `calls`. */
async function rig() {
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
    session_id: "s-tl",
    name: "tl:p",
    role: "tl",
    card_id: null,
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: "tl",
    cwd: "/w",
    status: "running",
    started_at: 1_000,
  });
  const calls = new TickCalls(clock);
  calls.holdBack(6 * SEC);
  // Slow fake reads: the rows deadline (45 s) ends.
  await calls.call("states read", async () => clock.advance(15 * SEC));
  await calls.call("states read", async () => clock.advance(15 * SEC));
  await calls.call("stage read", async () => clock.advance(21 * SEC));
  const posted: string[] = [];
  const unused = async (): Promise<never> => {
    throw new Error("unexpected call");
  };
  const runner: SessionRunner = {
    resume: unused,
    pane: unused,
    activity: unused,
    start: unused,
    stop: unused,
    status: unused,
    usage: unused,
    buckets: unused,
    idle: unused,
    machineSessions: unused,
    outsideWork: unused,
    detach: unused,
    once: unused,
    sendKeys: unused,
  };
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: {},
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
    ensure: async () => ({ ok: true, value: undefined }),
  };
  const ctx: TickCtx = {
    config: {},
    tracker: () => {
      throw new Error("no tracker");
    },
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    calls,
    life,
    version: "0.0.0",
    env: {},
    seams: {
      scan: unused,
      raiseCap: unused,
      spawn: unused,
      worker: { live: unused, stopUnit: unused },
    },
    escalation: { to: ["tl"], afterTicks: 0 },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
    // The fake tracker: the comment is posted inside a call of the pass, as the real tell is.
    tell: (argv) =>
      calls.call("tell", async () => {
        posted.push(argv.join(" "));
        return { exitCode: 0, stdout: "", stderr: "" };
      }),
  };
  return { calls, ctx, store, posted };
}

describe("escalation after the rows share has ended", () => {
  test("a rows call after the deadline is refused", async () => {
    const { calls } = await rig();
    expect(calls.ended()).toBe(true);
    await expect(calls.call("tracker.card", async () => 1)).rejects.toThrow(
      "share of the budget has ended",
    );
  });

  test("the escalate stage still posts its comment and records no refusal", async () => {
    const { ctx, store, posted } = await rig();
    const flag = { card: "A-1", key: "A-1:blocked", text: "A-1 is blocked: R" };
    await finishProject(
      { project: "p", tally: ctx.tally, carry: [flag], unsetOpen: undefined },
      ctx,
      async (_p, _c, f) => f,
    );
    expect(posted.length).toBeGreaterThan(0);
    // The rows deadline is back for the rows work of the next project.
    expect(ctx.calls?.ended()).toBe(true);
    const refused = store
      .eventsOfKind("tick.error", "tick.deferral")
      .filter((e) => JSON.stringify(e.data).includes("share of the budget"));
    expect(refused).toEqual([]);
  });
});
