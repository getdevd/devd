/** A gone verifier on a machine that takes no Engineer opens no machine-closed blocker. */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { passSteps } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { runSteps } from "../../../src/tick/steps.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { passTodoCards } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const sid = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`;
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const ROWS_MS = 1000;

type Opts = {
  /** Machine of the one gone session, which waits on a stop whose condition holds. */
  on: "hq" | "w1";
  verifier: boolean;
};

function world(o: Opts) {
  const dir = tempDir();
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "key\n");
  const machines: NonNullable<Config["machines"]> = {
    hq: { slots: 4, engineers: false },
    w2: {
      slots: 2,
      ssh: { host: "h2", user: "u", key: "/k" },
      repos: { p: ["/w2/p"], q: ["/w2/q"] },
    },
    w1: {
      slots: 2,
      ssh: { host: "h", user: "u", key: "/k" },
      repos: { p: ["/w1/p"], q: ["/w1/q"] },
    },
  };
  const conn = (name: string): NonNullable<Config["connections"]>[string] => ({
    kind: "linear",
    workspace: name,
    team: "A",
    api_key_env: "K",
    states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
  });
  const config: Config = {
    linear: { key_file: keyFile },
    connections: { c1: conn("w1"), c2: conn("w2") },
    projects: {
      p: {
        repo: "/r1",
        connection: "c1",
      },
      q: { repo: "/r2", connection: "c2" },
    },
    tick: { auto_spawn: true },
    machines,
    maxEngineers: 4,
  };
  const clock = new FakeClock(START);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const fakes = { p: new FakeTracker(STATES), q: new FakeTracker(STATES) };
  passTodoCards(fakes.p, (f) => f(store));
  passTodoCards(fakes.q, (f) => f(store));
  const { factory } = fakeFactory({ c1: fakes.p, c2: fakes.q });
  const runner = new StubRunner();
  const rows: Record<string, Record<string, unknown>[]> = { p: [], q: [] };
  void rows;
  fakes.q.put("Q-1", "Todo", "ready q");
  // hq takes no Engineer; w1 takes Engineers.
  const sessionId = sid(2);
  insertOpen(store, {
    session_id: sessionId,
    name: o.verifier ? "ver:W-1" : "eng:W-1",
    role: "engineer",
    card_id: "W-1",
    project: "p",
    machine: o.on,
    runtime: "fake",
    handle: "h",
    cwd: tempDir(),
    status: "running",
    started_at: START,
    ...(o.verifier ? { verifier: true } : {}),
  });
  store.recordSessionExit(sessionId, null);
  fakes.p.put("W-1", "In Progress", "waits");
  fakes.p.put("A-9", "Done", "dependency");
  store.appendEvent("tick.wait-stop", {
    session: sessionId,
    card: "W-1",
    project: "p",
    until: null,
    reason: "waits for A-9",
    rule: "waiting",
    condition: { kind: "dependency", ref: "A-9" },
    started: START - 1000,
  });
  store.appendEvent("session.exit", { session: sessionId, reason: "waiting", rule: "waiting" });
  addLiveTl(store, ["p", "q"], clock.now(), runner);
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines,
    maxEngineers: 4,
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: tempDir(),
    ensure: async () => ok(undefined),
  };
  /** A new pass context and budget: the rows budget of an earlier pass does not carry over. */
  const fresh = () => {
    const calls = new TickCalls(clock, { rowsMs: ROWS_MS });
    calls.holdBack(1);
    return { calls, ctx: ctxOf(calls) };
  };
  const ctxOf = (calls: TickCalls): TickCtx => ({
    config,
    tracker: calls.tracker(factory),
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: { HOME: dir, K: "key" },
    calls,
    seams: {
      scan: async (project: string) => {
        return { exitCode: 0, stdout: JSON.stringify({ rows: rows[project] ?? [] }), stderr: "" };
      },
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
  });
  /** One pass of the project steps: the starts of all projects, then their maintenance. */
  const pass = async () => {
    const { calls, ctx } = fresh();
    const steps = passSteps(ctx, config, calls).filter(
      (s) => s.name.startsWith("project:") || s.name.startsWith("maintenance:"),
    );
    await runSteps(ctx, steps);
  };
  return { pass, store };
}

const closed = (w: ReturnType<typeof world>, machine: string) =>
  w.store.listBlockers({}).filter((b) => b.cause === `machine-closed.${machine}`);
/** The session passed every hold before `closedReason`: the tick resumed it. */
const resumed = (w: ReturnType<typeof world>) =>
  w.store.eventsOfKind("session.resume").filter((e) => e.data.session === sid(2));

describe("C1: closedReason skips a verifier", () => {
  test("a gone verifier on hq opens no machine-closed.hq blocker", async () => {
    const w = world({ on: "hq", verifier: true });
    await w.pass();
    expect(resumed(w).length).toBeGreaterThan(0);
    expect(closed(w, "hq")).toHaveLength(0);
  });

  test("a gone Engineer on hq still opens it", async () => {
    const w = world({ on: "hq", verifier: false });
    await w.pass();
    expect(resumed(w).length).toBeGreaterThan(0);
    expect(closed(w, "hq")).toHaveLength(1);
  });

  test("a gone verifier on a worker machine opens none", async () => {
    const w = world({ on: "w1", verifier: true });
    await w.pass();
    expect(resumed(w).length).toBeGreaterThan(0);
    expect(closed(w, "w1")).toHaveLength(0);
  });
});
