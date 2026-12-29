/** A gone blocked Engineer on a closed machine holds back no start and opens one blocker. */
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
  /** The entry of the machine w1, where the gone Engineer sits; null leaves w1 out of the config. */
  w1?: { slots: number; engineers?: boolean } | null;
  maxEngineers?: number;
  /** The slots of hq, and the machine of the gone Engineer (default w1). */
  hqSlots?: number;
  goneOn?: string;
  /** A running Engineer of project p holds a slot, and a stopped one of p waits for a slot. */
  stoppedWaiter?: boolean;
};

function world(o: Opts = {}) {
  const dir = tempDir();
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "key\n");
  const machines: NonNullable<Config["machines"]> = {
    hq: { slots: o.hqSlots ?? 4 },
    w2: {
      slots: 2,
      ssh: { host: "h2", user: "u", key: "/k" },
      repos: { p: ["/w2/p"], q: ["/w2/q"] },
    },
    ...(o.w1 === null
      ? {}
      : {
          w1: {
            ...(o.w1 ?? { slots: 1 }),
            ssh: { host: "h", user: "u", key: "/k" },
            repos: { p: ["/w1/p"], q: ["/w1/q"] },
          },
        }),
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
    maxEngineers: o.maxEngineers ?? 4,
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
  fakes.p.put("P-1", "Todo", "ready p");
  fakes.q.put("Q-1", "Todo", "ready q");
  const addSession = (n: number, card: string, status: "running" | "gone", machine = "w1") => {
    insertOpen(store, {
      session_id: sid(n),
      name: `eng:${card}`,
      role: "engineer",
      card_id: card,
      project: "p",
      machine,
      runtime: "fake",
      handle: "h",
      cwd: `/${machine}/p-${n}`,
      status: "running",
      started_at: START,
    });
    if (status === "gone") store.recordSessionExit(sid(n), null);
    else runner.status_.set(sid(n), "running");
  };
  if (o.stoppedWaiter === true) {
    // The one slot is taken; a stopped Engineer whose condition holds finds no room.
    if (o.w1 === undefined || (o.w1 !== null && o.w1.engineers !== false && o.w1.slots >= 1))
      addSession(1, "R-1", "running");
    addSession(2, "W-1", "gone", o.goneOn);
    fakes.p.put("W-1", "In Progress", "waits");
    fakes.p.put("A-9", "Done", "dependency");
    const stop = store.appendEvent("tick.wait-stop", {
      session: sid(2),
      card: "W-1",
      project: "p",
      until: null,
      reason: "waits for A-9",
      rule: "waiting",
      condition: { kind: "dependency", ref: "A-9" },
      started: START - 1000,
    });
    store.appendEvent("session.exit", { session: sid(2), reason: "waiting", rule: "waiting" });
    void stop;
  }
  addLiveTl(store, ["p", "q"], clock.now(), runner);
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines,
    maxEngineers: o.maxEngineers ?? 4,
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: tempDir(),
    ensure: async () => ok(undefined),
  };
  const spawned: string[] = [];
  const phases: { phase: string; project: string | null }[] = [];
  const scans: string[] = [];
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
        scans.push(project);
        return { exitCode: 0, stdout: JSON.stringify({ rows: rows[project] ?? [] }), stderr: "" };
      },
      raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      spawn: async (argv: readonly string[]) => {
        spawned.push(String(argv[3]));
        return { exitCode: 0, stdout: "", stderr: "" };
      },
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
    phase: (phase, project) => {
      phases.push({ phase, project });
    },
  });
  /** One pass of the project steps: the starts of all projects, then their maintenance. */
  const pass = async () => {
    phases.length = 0;
    const { calls, ctx } = fresh();
    const steps = passSteps(ctx, config, calls).filter(
      (s) => s.name.startsWith("project:") || s.name.startsWith("maintenance:"),
    );
    await runSteps(ctx, steps);
  };
  const skips = (rule?: string) =>
    store
      .eventsOfKind("tick.start-skipped")
      .filter((e) => rule === undefined || e.data.rule === rule)
      .map((e) => e.data);
  const count = (phase: string, project?: string) =>
    phases.filter((x) => x.phase === phase && (project === undefined || x.project === project))
      .length;
  return { pass, store, spawned, phases, skips, count, runner, scans, clock };
}

const blockers = (w: ReturnType<typeof world>) => w.store.listBlockers({});
const slotWaits = (w: ReturnType<typeof world>) =>
  w.skips().filter((e) => e.reason === "slot-wait");

type Closed = {
  name: string;
  w1: { slots: number; engineers?: boolean };
  key: string;
  detail: string;
};
const CLOSED: Closed[] = [
  {
    name: "engineers false",
    w1: { slots: 1, engineers: false },
    key: "engineers",
    detail: "engineers is false",
  },
  { name: "slots 0", w1: { slots: 0 }, key: "slots", detail: "slots is 0" },
];

describe("C1: a closed machine holds back no start", () => {
  for (const c of CLOSED) {
    test(`${c.name}: the ready card starts and one blocker opens`, async () => {
      const w = world({ stoppedWaiter: true, w1: c.w1 });
      await w.pass();
      expect(slotWaits(w)).toHaveLength(0);
      expect(w.spawned).toContain("P-1");
      const found = blockers(w).filter((b) => b.cause === "machine-closed.w1");
      expect(found).toHaveLength(1);
      expect(found[0]?.remedy_kind).toBe("config");
      expect(found[0]?.remedy).toContain(`machines.w1.${c.key}`);
      expect(found[0]?.detail).toContain(c.detail);
      expect(JSON.parse(found[0]?.recheck ?? "{}")).toEqual({ kind: "holder-answer" });
      for (let i = 0; i < 10; i++) await w.pass();
      expect(blockers(w).filter((b) => b.cause === "machine-closed.w1")).toHaveLength(1);
    });
  }
});

describe("hq follows the same rule", () => {
  test("a gone Engineer on hq with slots 0 opens one blocker and holds back no start", async () => {
    const w = world({ stoppedWaiter: true, hqSlots: 0, goneOn: "hq" });
    await w.pass();
    expect(slotWaits(w)).toHaveLength(0);
    expect(w.spawned).toContain("P-1");
    expect(blockers(w).filter((b) => b.cause === "machine-closed.hq")).toHaveLength(1);
  });
});

describe("C2: the wait stays where it is needed", () => {
  test("a full machine that takes Engineers waits and names the card", async () => {
    const w = world({ stoppedWaiter: true, w1: { slots: 1 } });
    await w.pass();
    const waits = slotWaits(w);
    expect(waits.length).toBeGreaterThan(0);
    expect(waits[0]?.waiting).toEqual([{ card: "W-1", machine: "w1", takes: true }]);
    expect(w.spawned).not.toContain("P-1");
    expect(blockers(w)).toHaveLength(0);
  });

  test("the Engineer cap waits the same way", async () => {
    const w = world({ stoppedWaiter: true, w1: { slots: 3 }, maxEngineers: 1 });
    await w.pass();
    expect(slotWaits(w).length).toBeGreaterThan(0);
    expect(w.spawned).not.toContain("P-1");
    expect(blockers(w)).toHaveLength(0);
  });

  test("a machine with no entry starts the ready card and opens no blocker", async () => {
    const w = world({ stoppedWaiter: true, w1: null });
    await w.pass();
    expect(slotWaits(w)).toHaveLength(0);
    expect(w.spawned).toContain("P-1");
    expect(blockers(w)).toHaveLength(0);
  });
});
