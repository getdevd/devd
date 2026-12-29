import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import type { ProviderConfig } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { type MachinePowerRow, type NewSession, Store } from "../../../src/core/store.ts";
import type { SweepDeps } from "../../../src/machines/sweep.ts";
import type { MachineProvider, ObservedState, ProviderError } from "../../../src/machines/types.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import {
  type WorkerCallError,
  type WorkerClient,
  workerClient,
} from "../../../src/remote/worker.ts";
import { ran, sequencedTransport } from "../../helpers/fake-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** How long a stopper holds a machine before another sweep may ask about it: 5 minutes. */
const LEASE_MS = 5 * 60_000;

/** Loads the module inside the test, so a base without it fails by assertion. */
async function sweepMachines(d: SweepDeps) {
  const mod = await import("../../../src/machines/sweep.ts").catch(() => null);
  expect(mod).not.toBeNull();
  if (mod === null) throw new Error("unreachable");
  return mod.sweepMachines(d);
}

const MIN = 60_000;
const SSH = { host: "vm.tail.net", user: "dev", key: "/keys/id" };
const gce = (instance: string): ProviderConfig => ({
  kind: "gce",
  project: "p",
  zone: "z",
  instance,
  account: "a@b.c",
});
const MACHINES = {
  hq: { slots: 4, provider: gce("hqvm") },
  vm: { slots: 1, ssh: SSH, provider: gce("vm1") },
  plain: { slots: 1, ssh: SSH },
};

type Live = Awaited<ReturnType<WorkerClient["live"]>>;
const empty = (): Live => ok({ result: "ok", sessions: [], foreign: [], load1: 0.1, cores: 4 });
const listing = (): Live =>
  ok({
    result: "ok",
    sessions: [{ session_id: "s1", name: "eng:MOX-1" }],
    foreign: [],
    load1: 0.1,
    cores: 4,
  });
const liveWith = (foreign: number, load1: number, cores = 4): Live =>
  ok({
    result: "ok",
    sessions: [],
    foreign: Array.from({ length: foreign }, (_, i) => ({ pid: 100 + i, command: "claude" })),
    load1,
    cores,
  });
const liveError = (): Live => err<WorkerCallError>({ kind: "no-answer", detail: "no answer" });

const running = (changed_at: number, idle_polls: number): MachinePowerRow => ({
  machine: "vm",
  state: "running",
  changed_at,
  idle_polls,
  idle_since: idle_polls > 0 ? changed_at : null,
});

type RowAnswer = "running" | "stopped" | null;
const RUNNING: RowAnswer = "running";
const NO_GATE: Promise<void> | null = null;

const okStop = (): Result<void, ProviderError> => ok(undefined);

const stopFailed: ProviderError = { kind: "failed", exitCode: 1, detail: "quota" };

function row(machine: string, status: NewSession["status"] = "running"): NewSession {
  return {
    session_id: "00000000-0000-4000-8000-000000000001",
    name: "eng:MOX-1",
    role: "engineer",
    card_id: "MOX-1",
    project: "p1",
    machine,
    runtime: "remote",
    handle: "h",
    cwd: "/r",
    status,
    started_at: 1,
  };
}

/**
 * The store methods a base without them lacks. A test calls them through this, so that
 * a base fails by assertion here and not by a crash.
 */
function headStore(store: Store) {
  const has = (name: string) => expect(Reflect.has(store, name)).toBe(true);
  return {
    addSpawnIntent: (...a: Parameters<Store["addSpawnIntent"]>) => {
      has("addSpawnIntent");
      return store.addSpawnIntent(...a);
    },
    removeSpawnIntent: (...a: Parameters<Store["removeSpawnIntent"]>) => {
      has("removeSpawnIntent");
      return store.removeSpawnIntent(...a);
    },
    getMachineStop: (...a: Parameters<Store["getMachineStop"]>) => {
      has("getMachineStop");
      return store.getMachineStop(...a);
    },
    beginMachineStop: (...a: Parameters<Store["beginMachineStop"]>) => {
      has("beginMachineStop");
      return store.beginMachineStop(...a);
    },
    markMachineStopEnded: (...a: Parameters<Store["markMachineStopEnded"]>) => {
      has("markMachineStopEnded");
      return store.markMachineStopEnded(...a);
    },
  };
}

function rig(
  opts: {
    power?: MachinePowerRow | null;
    cloud?: ObservedState | ProviderError;
    /** The `sweep` block; the default of one idle minute stops a machine at the second poll. */
    sweep?: SweepDeps["config"]["sweep"] | null;
    /** The Engineer cap of the config. */
    maxEngineers?: number;
    /** Machines to use instead of `MACHINES`. */
    machines?: SweepDeps["config"]["machines"];
  } = {},
) {
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const power = opts.power === undefined ? running(0, 0) : opts.power;
  if (power !== null) store.setMachinePower(power);

  const calls: string[] = [];
  const warnings: string[] = [];
  const liveCalls: string[] = [];
  const statusCalls: string[] = [];
  const built: string[] = [];
  const cloud: ObservedState | ProviderError = opts.cloud ?? "running";
  const state = {
    cloud,
    stop: okStop(),
    live: [empty()],
    /** The answer of a row's status call; `null` is no answer. */
    rowStatus: RUNNING,
    /** When set, `provider.stop` waits for it: a stop call that is still out. */
    stopGate: NO_GATE,
    onStop: () => {},
    onLive: (_n: number) => {},
    onSet: (_row: MachinePowerRow) => {},
  };
  const provider: MachineProvider = {
    async start() {
      calls.push("start");
      return ok(undefined);
    },
    async stop() {
      calls.push("stop");
      state.onStop();
      if (state.stopGate !== null) await state.stopGate;
      return state.stop;
    },
    async identity() {
      return ok({ id: "unused", probe: ["true"] });
    },
    async status() {
      calls.push("status");
      return typeof state.cloud === "string"
        ? ok({ state: state.cloud, raw: state.cloud.toUpperCase() })
        : err(state.cloud);
    },
  };
  const hooked: SweepDeps["store"] = {
    getMachinePower: (m) => store.getMachinePower(m),
    runningSessions: () => store.runningSessions(),
    activeSpawnIntents: (m) => store.activeSpawnIntents(m),
    getMachineStop: (m) => store.getMachineStop(m),
    listSessions: () => store.listSessions(),
    markSessionUnreachable: (id, facts) => store.markSessionUnreachable(id, facts),
    markMachineStopEnded: (m, s) => store.markMachineStopEnded(m, s),
    resolveMachineStop: (m, s, n) => store.resolveMachineStop(m, s, n),
    appendEvent: (k, d) => store.appendEvent(k, d),
    beginMachineStop: (q) => {
      const res = store.beginMachineStop(q);
      const now = store.getMachinePower(q.seen.machine);
      if (res === "marked" && now !== null) state.onSet(now);
      return res;
    },
    setMachinePower: (r) => {
      store.setMachinePower(r);
      state.onSet(r);
    },
  };
  const deps: SweepDeps = {
    config: {
      machines: opts.machines ?? MACHINES,
      ...(opts.maxEngineers === undefined ? {} : { maxEngineers: opts.maxEngineers }),
      ...(opts.sweep === null ? {} : { sweep: opts.sweep ?? { idle_minutes: 1 } }),
    },
    store: hooked,
    clock,
    providers: (config) => {
      built.push(config.instance);
      return provider;
    },
    logger: new MemoryLogger(clock),
    worker: {
      async live(alias) {
        liveCalls.push(alias);
        const n = liveCalls.length - 1;
        state.onLive(n);
        const a = state.live[Math.min(n, state.live.length - 1)];
        if (a === undefined) throw new Error("no scripted live");
        return a;
      },
      async status(alias, id) {
        statusCalls.push(`${alias}:${id}`);
        if (state.rowStatus === null)
          return err<WorkerCallError>({ kind: "no-answer", detail: "no answer" });
        return ok({
          result: state.rowStatus,
          session_id: id,
          name: "eng:MOX-1",
          handle: "h",
          cwd: "/r",
        });
      },
    },
    lockDir: tempDir(),
    warn: (l) => warnings.push(l),
  };
  const poll = () => sweepMachines(deps);
  const stops = () => calls.filter((c) => c === "stop").length;
  const record = () => store.getMachinePower("vm");
  const events = () => store.listEvents().filter((e) => e.kind === "machine.stop");
  return {
    clock,
    store,
    head: headStore(store),
    state,
    calls,
    warnings,
    liveCalls,
    built,
    poll,
    stops,
    record,
    events,
    deps,
  };
}

describe("sweepMachines: stopping an idle machine", () => {
  test("a machine with no record gets the running record and a grace from now", async () => {
    const r = rig({ power: null });
    await r.poll();
    expect(r.record()).toEqual({
      machine: "vm",
      state: "running",
      changed_at: 1_000_000,
      idle_polls: 0,
      idle_since: 1_000_000,
    });
    expect(r.stops()).toBe(0);
  });

  test("two empty polls 10 minutes after the start stop it once and record stopped", async () => {
    const r = rig({ power: running(0, 0) });
    r.clock.advance(10 * MIN);
    let seen: string | undefined;
    r.state.onStop = () => {
      seen = r.record()?.state;
    };
    await r.poll();
    expect(r.record()).toMatchObject({ state: "running", idle_polls: 1 });
    expect(r.stops()).toBe(0);
    r.clock.advance(MIN);
    await r.poll();
    expect(r.stops()).toBe(1);
    expect(seen).toBe("stopping");
    expect(r.record()).toEqual({
      machine: "vm",
      state: "stopped",
      changed_at: r.clock.now(),
      idle_polls: 0,
      idle_since: null,
    });
    expect(r.warnings).toEqual([]);
    await r.poll();
    expect(r.stops()).toBe(1);
  });

  test("two empty polls before the 10 minutes never stop it", async () => {
    const r = rig({
      power: { ...running(1_000_000, 0), idle_since: 1_000_000 },
    });
    r.clock.advance(10 * MIN - 1);
    for (let i = 0; i < 4; i++) await r.poll();
    expect(r.stops()).toBe(0);
    expect(r.record()).toMatchObject({ state: "running", changed_at: 1_000_000, idle_polls: 4 });
    r.clock.advance(1);
    await r.poll();
    expect(r.stops()).toBe(1);
  });

  test("a record renewed by a start keeps the machine for 10 minutes, not longer", async () => {
    const r = rig({ power: running(1_000_000, 20) });
    r.clock.advance(9 * MIN);
    await r.poll();
    await r.poll();
    expect(r.stops()).toBe(0);
    r.clock.advance(MIN);
    await r.poll();
    expect(r.stops()).toBe(1);
  });

  test("a failing stop warns and leaves the machine running with a fresh grace", async () => {
    const r = rig({ power: running(0, 1) });
    r.state.stop = err(stopFailed);
    r.clock.advance(10 * MIN);
    await r.poll();
    expect(r.stops()).toBe(1);
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain("machine vm: could not stop");
    expect(r.warnings[0]).toContain("quota");
    expect(r.record()).toEqual({
      machine: "vm",
      state: "running",
      changed_at: r.clock.now(),
      idle_polls: 0,
      idle_since: null,
    });
  });
});

describe("sweepMachines: a machine with a session", () => {
  const seeded = running(0, 1);

  test("a live HQ row resets the count and is never stopped", async () => {
    const r = rig({ power: seeded });
    r.store.insertSession(row("vm"));
    r.clock.advance(20 * MIN);
    await r.poll();
    await r.poll();
    expect(r.record()?.idle_polls).toBe(0);
    expect(r.stops()).toBe(0);
  });

  test("a gone HQ row does not count", async () => {
    const r = rig({ power: seeded });
    r.store.insertSession(row("vm", "gone"));
    r.clock.advance(20 * MIN);
    await r.poll();
    expect(r.stops()).toBe(1);
  });

  describe("a gone Engineer that waits to resume", () => {
    const repos = { p1: ["/r"] };
    const twoMachines = {
      hq: { slots: 4 },
      vm: { slots: 1, ssh: SSH, repos, provider: gce("vm1") },
      plain: { slots: 1, ssh: SSH, repos },
      m1: { slots: 1, ssh: SSH, repos },
      m2: { slots: 1, ssh: SSH, repos },
      m3: { slots: 1, ssh: SSH, repos },
    };
    /** `vm` is idle and holds a gone Engineer; `plain` is up with one live Engineer; `extra` more run on m1 to m3, one per machine. */
    function strandRig(maxEngineers: number, extra: number) {
      const r = rig({ power: seeded, machines: twoMachines, maxEngineers });
      const live = (id: string, name: string, machine: string): NewSession => ({
        ...row(machine),
        session_id: id,
        name,
        card_id: name.slice(4),
      });
      r.store.setMachinePower({ ...running(0, 0), machine: "plain" });
      r.store.insertSession(row("vm", "gone"));
      r.store.insertSession(live("00000000-0000-4000-8000-000000000002", "eng:B-1", "plain"));
      for (let i = 1; i <= extra; i++)
        r.store.insertSession(
          live(`00000000-0000-4000-8000-00000000001${i}`, `eng:H-${i}`, `m${i}`),
        );
      r.clock.advance(20 * MIN);
      return r;
    }

    test("the cap is reached: no machine has a slot, so the machine keeps running", async () => {
      const r = strandRig(1, 0);
      await r.poll();
      expect(r.stops()).toBe(0);
      expect(r.warnings.join("\n")).toContain("could not resume");
    });

    test("the cap of four is reached: the machine keeps running", async () => {
      const r = strandRig(4, 3);
      await r.poll();
      expect(r.stops()).toBe(0);
    });

    test("below the cap a slot exists, so the machine may stop", async () => {
      const r = strandRig(4, 2);
      await r.poll();
      expect(r.stops()).toBe(1);
    });
  });

  test("a non-empty live resets the count", async () => {
    const r = rig({ power: seeded });
    r.state.live = [listing()];
    r.clock.advance(20 * MIN);
    await r.poll();
    expect(r.record()?.idle_polls).toBe(0);
    expect(r.stops()).toBe(0);
    expect(r.warnings).toEqual([]);
  });

  test("a live error resets the count, warns and never stops", async () => {
    const r = rig({ power: seeded });
    r.state.live = [liveError()];
    r.clock.advance(20 * MIN);
    await r.poll();
    expect(r.record()?.idle_polls).toBe(0);
    expect(r.stops()).toBe(0);
    expect(r.warnings).toEqual(["machine vm: could not list its sessions: no answer"]);
  });

  test("a live that throws or says failed counts as an error", async () => {
    const a = rig({ power: seeded });
    a.state.onLive = () => {
      throw new Error("boom");
    };
    a.clock.advance(20 * MIN);
    await a.poll();
    expect(a.stops()).toBe(0);
    expect(a.warnings[0]).toContain("boom");
    const b = rig({ power: seeded });
    b.state.live = [ok({ result: "failed", reason: "no devd" })];
    b.clock.advance(20 * MIN);
    await b.poll();
    expect(b.stops()).toBe(0);
    expect(b.warnings[0]).toContain("no devd");
  });
});

describe("sweepMachines: races leave the machine running", () => {
  const seeded = running(0, 1);

  test("a session row inserted after the idle count", async () => {
    const r = rig({ power: seeded });
    r.clock.advance(10 * MIN);
    r.state.onSet = (set) => {
      if (set.idle_polls >= 2 && r.store.runningSessions().length === 0)
        r.store.insertSession(row("vm"));
    };
    await r.poll();
    expect(r.stops()).toBe(0);
    expect(r.record()).toMatchObject({ state: "running", idle_polls: 0 });
  });

  test("a live that turns non-empty on the second call", async () => {
    const r = rig({ power: seeded });
    r.state.live = [empty(), listing()];
    r.clock.advance(10 * MIN);
    await r.poll();
    expect(r.liveCalls).toEqual(["vm", "vm"]);
    expect(r.stops()).toBe(0);
    expect(r.record()?.state).toBe("running");
  });

  test("a start that moved changed_at after the idle count", async () => {
    const r = rig({ power: seeded });
    r.clock.advance(10 * MIN);
    r.state.onSet = (set) => {
      if (set.idle_polls >= 2 && set.changed_at === 0)
        r.store.setMachinePower({ ...set, changed_at: r.clock.now(), idle_polls: 0 });
    };
    await r.poll();
    expect(r.stops()).toBe(0);
    expect(r.record()).toEqual({
      machine: "vm",
      state: "running",
      changed_at: r.clock.now(),
      idle_polls: 0,
      idle_since: 0,
    });
  });

  test("a start during the second session check keeps its record", async () => {
    const r = rig({ power: seeded });
    r.clock.advance(10 * MIN);
    const started = running(r.clock.now(), 0);
    r.state.onLive = (n) => {
      if (n === 1) r.store.setMachinePower(started);
    };
    await r.poll();
    expect(r.liveCalls).toEqual(["vm", "vm"]);
    expect(r.stops()).toBe(0);
    expect(r.record()).toEqual(started);
  });

  test("a live error on the second call warns and resets the count", async () => {
    const r = rig({ power: seeded });
    r.state.live = [empty(), liveError()];
    r.clock.advance(10 * MIN);
    await r.poll();
    expect(r.stops()).toBe(0);
    expect(r.warnings).toEqual(["machine vm: not stopped: could not list its sessions: no answer"]);
    expect(r.record()).toMatchObject({ state: "running", idle_polls: 0 });
  });

  test("a non-empty second live resets the count", async () => {
    const r = rig({ power: seeded });
    r.state.live = [empty(), listing()];
    r.clock.advance(10 * MIN);
    await r.poll();
    expect(r.record()).toMatchObject({ state: "running", idle_polls: 0 });
  });

  test("a start during the session check keeps its record", async () => {
    const r = rig({ power: seeded });
    r.clock.advance(10 * MIN);
    const started: MachinePowerRow = {
      machine: "vm",
      state: "running",
      changed_at: r.clock.now(),
      idle_polls: 0,
      idle_since: null,
    };
    r.state.onLive = () => r.store.setMachinePower(started);
    await r.poll();
    expect(r.stops()).toBe(0);
    expect(r.record()).toEqual(started);
  });
});

describe("sweepMachines: which machines", () => {
  test("hq and a machine with no provider are never asked or stopped", async () => {
    const r = rig();
    r.clock.advance(20 * MIN);
    await r.poll();
    await r.poll();
    expect(r.built).toEqual(["vm1", "vm1"]);
    expect(new Set(r.liveCalls)).toEqual(new Set(["vm"]));
    expect(r.store.getMachinePower("hq")).toBeNull();
    expect(r.store.getMachinePower("plain")).toBeNull();
  });

  test("an unreachable row does not keep its VM up", async () => {
    const r = rig({ power: running(0, 0) });
    r.store.insertSession(row("vm"));
    expect(Reflect.has(r.store, "markSessionUnreachable")).toBe(true);
    r.store.markSessionUnreachable("00000000-0000-4000-8000-000000000001", {
      error: "no route",
      power_state: "RUNNING",
      last_activity_at: 1,
      liveness: null,
    });
    r.clock.advance(10 * MIN);
    await r.poll();
    r.clock.advance(MIN);
    await r.poll();
    expect(r.stops()).toBe(1);
  });

  test("a stopped VM makes each live row on it unreachable with the cloud power state", async () => {
    const r = rig({
      power: { machine: "vm", state: "stopped", changed_at: 0, idle_polls: 0 },
      cloud: "stopped",
    });
    r.store.insertSession(row("vm"));
    r.store.insertSession({
      ...row("vm"),
      session_id: "00000000-0000-4000-8000-000000000002",
      name: "eng:MOX-2",
      card_id: "MOX-2",
    });
    r.store.recordSessionExit("00000000-0000-4000-8000-000000000002", "done");
    await r.poll();
    const live = r.store.getSession("00000000-0000-4000-8000-000000000001");
    expect(live?.status).toBe("unreachable");
    expect(live?.power_state).toBe("STOPPED");
    expect(r.store.getSession("00000000-0000-4000-8000-000000000002")?.status).toBe("gone");
  });

  test("a machine recorded stopped is never stopped and gets no live call", async () => {
    const r = rig({
      power: { machine: "vm", state: "stopped", changed_at: 0, idle_polls: 0 },
      cloud: "stopped",
    });
    r.clock.advance(20 * MIN);
    await r.poll();
    await r.poll();
    expect(r.stops()).toBe(0);
    expect(r.liveCalls).toEqual([]);
    expect(r.record()?.state).toBe("stopped");
  });
});

const RUNNING_OR_STOPPING: MachinePowerRow["state"][] = ["running", "stopping"];
const STOPPING_OR_STOPPED: MachinePowerRow["state"][] = ["stopping", "stopped"];
const ANY_STATE: MachinePowerRow["state"][] = ["running", "stopping", "stopped"];

describe("sweepMachines: the record follows the cloud", () => {
  const rec = (state: MachinePowerRow["state"]): MachinePowerRow => ({
    machine: "vm",
    state,
    changed_at: 5,
    idle_polls: 1,
    idle_since: null,
  });
  const fixed = (state: MachinePowerRow["state"]) => ({
    machine: "vm",
    state,
    changed_at: 1_000_000,
    idle_polls: 0,
    idle_since: null,
  });

  test("stopped in the cloud repairs a running or stopping record", async () => {
    for (const state of RUNNING_OR_STOPPING) {
      const r = rig({ power: rec(state), cloud: "stopped" });
      await r.poll();
      expect(r.record()).toEqual(fixed("stopped"));
      expect(r.liveCalls).toEqual([]);
    }
  });

  test("running in the cloud repairs a stopping or stopped record", async () => {
    for (const state of STOPPING_OR_STOPPED) {
      const r = rig({ power: rec(state), cloud: "running" });
      await r.poll();
      expect(r.record()).toEqual({
        ...fixed("running"),
        idle_since: state === "stopped" ? 1_000_000 : null,
      });
      expect(r.stops()).toBe(0);
      expect(r.liveCalls).toEqual([]);
    }
  });

  test("a status error warns and changes nothing", async () => {
    const r = rig({ power: rec("stopping"), cloud: stopFailed });
    await r.poll();
    expect(r.record()).toEqual(rec("stopping"));
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain("machine vm:");
  });

  test("changing changes nothing", async () => {
    for (const state of ANY_STATE) {
      const r = rig({ power: rec(state), cloud: "changing" });
      await r.poll();
      expect(r.record()).toEqual(rec(state));
      expect(r.liveCalls).toEqual([]);
      expect(r.warnings).toEqual([]);
    }
  });
});

/** A machine that has been idle long enough for the next poll to stop it, but for the rig. */
function ready() {
  const r = rig({ power: running(0, 1) });
  r.clock.advance(10 * MIN);
  return r;
}

describe("sweepMachines: each busy source alone keeps the machine", () => {
  const CASES: [string, (r: ReturnType<typeof ready>) => void][] = [
    ["(a) an HQ row that answers", (r) => r.store.insertSession(row("vm"))],
    [
      "(b) a session in the worker list",
      (r) => {
        r.state.live = [listing()];
      },
    ],
    [
      "(c) a worker list with a session that has no pane",
      (r) => {
        r.state.live = [
          ok({
            result: "ok",
            sessions: [{ session_id: "devd-nohup", name: "devd-nohup" }],
            foreign: [],
            load1: 0.1,
            cores: 4,
          }),
        ];
      },
    ],
    [
      "(d) a spawn in flight",
      (r) => expect(r.head.addSpawnIntent("spawn-1:vm", "vm", 10 * MIN)).toBe(true),
    ],
    [
      "(e) a stale row",
      (r) => {
        r.store.insertSession(row("vm"));
        r.state.rowStatus = null;
      },
    ],
  ];

  test.each(CASES)("%s", async (_name, arrange) => {
    const r = ready();
    arrange(r);
    for (let i = 0; i < 3; i++) await r.poll();
    expect(r.stops()).toBe(0);
    expect(r.record()?.state).toBe("running");
    expect(r.record()?.idle_polls).toBe(0);
    expect(r.events()).toEqual([]);
  });

  test("with all four empty the same machine is stopped", async () => {
    const r = ready();
    for (let i = 0; i < 2; i++) await r.poll();
    expect(r.stops()).toBe(1);
  });

  test("an HQ row on another machine does not keep this one", async () => {
    const r = ready();
    r.store.insertSession(row("plain"));
    await r.poll();
    expect(r.stops()).toBe(1);
  });

  test("a spawn intent that has lapsed does not keep the machine", async () => {
    const r = ready();
    r.head.addSpawnIntent("spawn-1:vm", "vm", MIN);
    r.clock.advance(MIN);
    await r.poll();
    expect(r.stops()).toBe(1);
  });

  test("a spawn that released its intent after writing its row is a row", async () => {
    const r = ready();
    r.head.addSpawnIntent("spawn-1:vm", "vm", 10 * MIN);
    r.store.insertSession(row("vm"));
    r.head.removeSpawnIntent("spawn-1:vm");
    await r.poll();
    await r.poll();
    expect(r.stops()).toBe(0);
  });
});

describe("sweepMachines: a worker list that fails counts as busy", () => {
  test.each([
    ["no answer", () => [liveError()]],
    ["a reply that says failed", () => [ok({ result: "failed", reason: "no devd" })]],
  ] satisfies [string, () => Live[]][])("%s", async (_name, script) => {
    const r = ready();
    r.state.live = script();
    for (let i = 0; i < 3; i++) await r.poll();
    expect(r.stops()).toBe(0);
    expect(r.events()).toEqual([]);
  });

  test("a call that throws", async () => {
    const r = ready();
    r.state.onLive = () => {
      throw new Error("ssh: connection reset");
    };
    for (let i = 0; i < 3; i++) await r.poll();
    expect(r.stops()).toBe(0);
    expect(r.warnings[0]).toContain("connection reset");
  });

  test("a timeout of the real worker client", async () => {
    const r = ready();
    const transport: Transport = {
      async exec() {
        // hygiene-allow real-deadline: a value in a faked error; nothing waits.
        return err({ kind: "timeout", timeoutMs: 30_000 });
      },
    };
    const real = workerClient(transport);
    const deps = { ...r.deps, worker: real };
    const { sweepMachines } = await import("../../../src/machines/sweep.ts");
    for (let i = 0; i < 3; i++) await sweepMachines(deps);
    expect(r.stops()).toBe(0);
    expect(r.warnings[0]).toContain("no answer within 30000 ms");
    expect(r.events()).toEqual([]);
  });
});

describe("sweepMachines: the last look before the provider call", () => {
  /** Puts a row on the machine the moment the record turns `stopping`: a spawn that got in late. */
  function spawnAfterMark(r: ReturnType<typeof ready>) {
    r.state.onSet = (set) => {
      if (set.state === "stopping" && r.store.runningSessions().length === 0)
        r.store.insertSession(row("vm"));
    };
  }

  test("a spawn placed between the idle look and the stop refuses the stop", async () => {
    const r = ready();
    spawnAfterMark(r);
    await r.poll();
    await r.poll();
    expect(r.stops()).toBe(0);
    expect(r.events()).toEqual([]);
    expect(r.record()).toEqual({
      machine: "vm",
      state: "running",
      changed_at: 0,
      idle_polls: 0,
      idle_since: null,
      busy_at: r.clock.now(),
    });
    expect(r.head.getMachineStop("vm")).toBeNull();
  });

  test("a spawn that holds an intent before the mark is refused by the mark itself", async () => {
    const r = ready();
    // The sweep reads no intent in its first look under the lock: one arrives while that look
    // waits on the worker, so only the mark itself can see it.
    r.state.onLive = (n) => {
      if (n === 1) r.head.addSpawnIntent("spawn-9:vm", "vm", 10 * MIN);
    };
    await r.poll();
    expect(r.liveCalls).toHaveLength(2);
    expect(r.stops()).toBe(0);
    expect(r.record()).toMatchObject({ state: "running", idle_polls: 0 });
    expect(r.events()).toEqual([]);
  });
});

/** Lets every promise that can settle without a timer settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 200; i++) await Promise.resolve();
}

/** The placement a spawn makes for a card of project `p`, for the machine list of the rig. */
async function placement(r: ReturnType<typeof rig>, reachable: string[]) {
  const { placeEngineerStarting } = await import("../../../src/sessions/place.ts");
  const started: string[] = [];
  const placed = await placeEngineerStarting({
    machines: { vm: { slots: 1, ssh: SSH, repos: { p: ["/r1"] }, provider: gce("vm1") } },
    project: "p",
    running: r.store.runningSessions(),
    reachable: new Set(reachable),
    power: (alias) => r.store.getMachinePower(alias),
    ensure: async (alias) => {
      started.push(alias);
      return ok(undefined);
    },
  });
  return { placed, started };
}

describe("sweepMachines: a stopping machine belongs to its stopper", () => {
  function gate() {
    let open: () => void = () => {};
    const promise = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { promise, open };
  }

  type Paused = {
    r: ReturnType<typeof rig>;
    g: ReturnType<typeof gate>;
    first: Promise<void>;
  };

  /**
   * Runs `body` while a stop call is out, and the sweep that made it is waiting on it. Whatever
   * the body does, the gate is opened and the sweep is awaited at the end.
   */
  async function whilePaused(body: (p: Paused) => Promise<void>): Promise<void> {
    const r = rig({ power: running(0, 1) });
    const g = gate();
    r.state.stopGate = g.promise;
    r.clock.advance(10 * MIN);
    const first = r.poll();
    try {
      await settle();
      expect(r.calls.filter((c) => c === "stop")).toEqual(["stop"]);
      await body({ r, g, first });
    } finally {
      g.open();
      await first;
    }
  }

  test("a second sweep and a spawn leave it stopping until the provider reports a stop", () =>
    whilePaused(async ({ r, g, first }) => {
      expect(r.record()?.state).toBe("stopping");

      await r.poll();
      expect(r.record()?.state).toBe("stopping");
      expect(r.stops()).toBe(1);

      const blocked = await placement(r, ["vm"]);
      expect(blocked.placed.ok).toBe(false);
      expect(blocked.started).toEqual([]);

      g.open();
      await first;
      expect(r.record()?.state).toBe("stopped");
      const after = await placement(r, []);
      expect(after.placed.ok).toBe(true);
      expect(after.started).toEqual(["vm"]);
    }));

  test("a lease that expires with the stop call still out keeps the machine blocked", () =>
    whilePaused(async ({ r, g, first }) => {
      r.clock.advance(LEASE_MS + 1);
      await r.poll();
      await r.poll();
      expect(r.record()?.state).toBe("stopping");
      expect(r.head.getMachineStop("vm")?.ended_at).toBeNull();
      expect((await placement(r, ["vm"])).placed.ok).toBe(false);
      g.open();
      await first;
      expect(r.record()?.state).toBe("stopped");
    }));

  test("a stop call that returned an error leaves the machine running for the stopper itself", () =>
    whilePaused(async ({ r, g, first }) => {
      r.state.stop = err(stopFailed);
      g.open();
      await first;
      expect(r.record()).toMatchObject({ state: "running", idle_polls: 0 });
      expect(r.head.getMachineStop("vm")).toBeNull();
      expect(r.warnings[0]).toContain("could not stop");
    }));

  test("the cloud reporting stopped settles another stopper's record", () =>
    whilePaused(async ({ r, g, first }) => {
      r.state.cloud = "stopped";
      await r.poll();
      expect(r.record()).toMatchObject({ state: "stopped" });
      expect(r.head.getMachineStop("vm")).toBeNull();
      // The stopper's late answer cannot undo what the other sweep recorded.
      r.state.cloud = "running";
      g.open();
      await first;
      expect(r.record()?.state).toBe("stopped");
    }));

  test("after the lease, a stop recorded as ended without effect and a running machine release it", async () => {
    const r = rig({ power: running(0, 2) });
    r.head.beginMachineStop({
      seen: running(0, 2),
      stopper: "7:abc",
      lease_until: r.clock.now() + LEASE_MS,
    });
    r.head.markMachineStopEnded("vm", "7:abc");
    await r.poll();
    expect(r.record()?.state).toBe("stopping");
    r.clock.advance(LEASE_MS);
    await r.poll();
    expect(r.record()).toEqual({
      machine: "vm",
      state: "running",
      changed_at: r.clock.now(),
      idle_polls: 0,
      idle_since: null,
    });
    expect(r.head.getMachineStop("vm")).toBeNull();
  });

  test("a stopper that left no record of an ended call keeps the machine, whatever its process does", async () => {
    const r = rig({ power: running(0, 2) });
    r.head.beginMachineStop({
      seen: running(0, 2),
      stopper: "7:abc",
      lease_until: r.clock.now() + LEASE_MS,
    });
    r.clock.advance(LEASE_MS);
    await r.poll();
    expect(r.record()?.state).toBe("stopping");
    r.clock.advance(LEASE_MS);
    await r.poll();
    expect(r.record()?.state).toBe("stopping");
    expect(r.head.getMachineStop("vm")?.ended_at).toBeNull();
  });

  test("a stopping record that no stopper claims is released", async () => {
    const r = rig({ power: { machine: "vm", state: "stopping", changed_at: 5, idle_polls: 2 } });
    await r.poll();
    expect(r.record()?.state).toBe("running");
  });

  test("no spawn intent is taken on a stopping machine", () =>
    whilePaused(async ({ r, g, first }) => {
      expect(r.head.addSpawnIntent("spawn-1:vm", "vm", MIN)).toBe(false);
      g.open();
      await first;
    }));
});

describe("sweepMachines: the stop event", () => {
  test("a stop writes one event naming the machine, the evidence and the caller", async () => {
    const r = ready();
    await r.poll();
    await r.poll();
    expect(r.stops()).toBe(1);
    const events = r.events();
    expect(events).toHaveLength(1);
    expect(events[0]?.data).toEqual({
      machine: "vm",
      caller: "sweep",
      evidence: {
        hq_rows: [],
        worker_sessions: [],
        worker_error: null,
        spawns_in_flight: [],
        stale_rows: [],
        foreign: [],
        load_busy: null,
        idle_polls: 2,
      },
    });
  });

  test("a stop that fails still wrote its event, and a refused one writes none", async () => {
    const failing = ready();
    failing.state.stop = err(stopFailed);
    await failing.poll();
    await failing.poll();
    expect(failing.events()).toHaveLength(1);

    const refused = ready();
    refused.store.insertSession(row("vm"));
    await refused.poll();
    await refused.poll();
    expect(refused.events()).toEqual([]);
  });
});

/** The idle count a stop event records in its evidence. */
function stopCount(data: unknown): number | undefined {
  const parsed = z.object({ evidence: z.object({ idle_polls: z.number() }) }).safeParse(data);
  return parsed.success ? parsed.data.evidence.idle_polls : undefined;
}

describe("sweepMachines: the idle window", () => {
  /** Polls `n` times, one minute apart, the first at the current time. */
  async function pollEvery(r: ReturnType<typeof rig>, n: number) {
    for (let i = 0; i < n; i++) {
      if (i > 0) r.clock.advance(MIN);
      await r.poll();
    }
  }

  /** A machine recorded `running` 3 hours ago. */
  const old = (sweep?: { idle_minutes: number } | null) => {
    const r = rig({ power: running(0, 0), sweep });
    r.clock.advance(180 * MIN);
    const count = () => stopCount(r.events()[0]?.data);
    return { r, count };
  };

  test("30 idle polls do not stop it, the 31st does, with a count of 31", async () => {
    const { r, count } = old(null);
    await pollEvery(r, 30);
    expect(r.stops()).toBe(0);
    expect(r.record()?.idle_polls).toBe(30);
    r.clock.advance(MIN);
    await r.poll();
    expect(r.stops()).toBe(1);
    expect(count()).toBe(31);
  });

  const BUSY: [string, (r: ReturnType<typeof rig>) => () => void][] = [
    [
      "a live HQ row",
      (r) => {
        r.store.insertSession(row("vm"));
        return () => r.store.deleteSession(row("vm").session_id);
      },
    ],
    [
      "a worker session",
      (r) => {
        r.state.live = [listing()];
        return () => {
          r.state.live = [empty()];
        };
      },
    ],
    [
      "a spawn in flight",
      (r) => {
        expect(r.head.addSpawnIntent("spawn-1:vm", "vm", 5 * MIN)).toBe(true);
        return () => r.head.removeSpawnIntent("spawn-1:vm");
      },
    ],
    [
      "a stale row",
      (r) => {
        r.store.insertSession(row("vm"));
        r.state.rowStatus = null;
        return () => r.store.deleteSession(row("vm").session_id);
      },
    ],
    [
      "a failed list call",
      (r) => {
        r.state.live = [liveError()];
        return () => {
          r.state.live = [empty()];
        };
      },
    ],
  ];

  test.each(BUSY)("a poll that finds %s resets the count to 0", async (_name, makeBusy) => {
    const { r, count } = old(null);
    await pollEvery(r, 10);
    expect(r.record()?.idle_polls).toBe(10);
    const clear = makeBusy(r);
    r.clock.advance(MIN);
    await r.poll();
    expect(r.record()).toMatchObject({ state: "running", idle_polls: 0 });
    clear();
    // The busy look pauses the looks for 5 minutes.
    r.clock.advance(5 * MIN);
    for (let i = 0; i < 30; i++) {
      r.clock.advance(MIN);
      await r.poll();
    }
    expect(r.stops()).toBe(0);
    expect(r.record()?.idle_polls).toBe(30);
    r.clock.advance(MIN);
    await r.poll();
    expect(r.stops()).toBe(1);
    expect(count()).toBe(31);
  });

  test("with idle_minutes 3 it stops at the 4th idle poll and not before", async () => {
    const { r, count } = old({ idle_minutes: 3 });
    await pollEvery(r, 3);
    expect(r.stops()).toBe(0);
    r.clock.advance(MIN);
    await r.poll();
    expect(r.stops()).toBe(1);
    expect(count()).toBe(4);
  });

  test("the count is the one the stop saw, and the grace holds a long count back", async () => {
    const r = rig({ power: running(1_000_000, 0), sweep: { idle_minutes: 3 } });
    const count = () => stopCount(r.events()[0]?.data);
    for (let minute = 1; minute <= 9; minute++) {
      r.clock.advance(MIN);
      await r.poll();
    }
    expect(r.record()?.idle_polls).toBe(9);
    expect(r.stops()).toBe(0);
    r.clock.advance(MIN);
    await r.poll();
    expect(r.stops()).toBe(1);
    expect(count()).toBe(10);
  });

  test("a change to the config is read at the next poll", async () => {
    const { r } = old({ idle_minutes: 30 });
    await pollEvery(r, 5);
    expect(r.stops()).toBe(0);
    const changed: SweepDeps = {
      ...r.deps,
      config: { ...r.deps.config, sweep: { idle_minutes: 3 } },
    };
    r.clock.advance(MIN);
    await sweepMachines(changed);
    expect(r.stops()).toBe(1);
  });
});

describe("sweepMachines: work outside demo 1.5", () => {
  /** Polls until the grace and the idle count would stop a clean machine. */
  async function polls(r: ReturnType<typeof rig>, n = 4) {
    r.clock.advance(10 * MIN);
    for (let i = 0; i < n; i++) {
      await r.poll();
      r.clock.advance(MIN);
    }
  }
  const busyLines = (r: ReturnType<typeof rig>) =>
    r.warnings.filter((w) => w.includes("busy outside devd"));

  test("an idle machine with a low load stops", async () => {
    const r = rig({ power: running(0, 0) });
    r.state.live = [liveWith(0, 0.1)];
    await polls(r);
    expect(r.stops()).toBe(1);
  });

  test("one agent process outside devd keeps it running and warns", async () => {
    const r = rig({ power: running(0, 0) });
    r.state.live = [liveWith(1, 0.1)];
    await polls(r);
    expect(r.stops()).toBe(0);
    expect(r.record()?.idle_polls).toBe(0);
    expect(busyLines(r)[0]).toBe("machine vm: busy outside devd: 1 agent process(es)");
  });

  test("a load of 1.0 on 4 cores keeps it running at the default fraction", async () => {
    const r = rig({ power: running(0, 0) });
    r.state.live = [liveWith(0, 1.0)];
    await polls(r);
    expect(r.stops()).toBe(0);
    expect(busyLines(r)[0]).toBe("machine vm: busy outside devd: load 1 on 4 cores");
    expect(busyLines(r).some((w) => w.includes("agent process"))).toBe(false);
  });

  test("sweep.load_fraction 0.5 stops at load 1.0 on 4 cores and not at 2.0", async () => {
    const low = rig({ power: running(0, 0), sweep: { idle_minutes: 1, load_fraction: 0.5 } });
    low.state.live = [liveWith(0, 1.0)];
    await polls(low);
    expect(low.stops()).toBe(1);
    const high = rig({ power: running(0, 0), sweep: { idle_minutes: 1, load_fraction: 0.5 } });
    high.state.live = [liveWith(0, 2.0)];
    await polls(high);
    expect(high.stops()).toBe(0);
  });

  test("a config edited between two polls is used by the second poll", async () => {
    const r = rig({ power: running(0, 0), sweep: { idle_minutes: 1, load_fraction: 0.5 } });
    r.state.live = [liveWith(0, 2.0)];
    r.clock.advance(10 * MIN);
    await r.poll();
    await r.poll();
    expect(r.stops()).toBe(0);
    const edited: SweepDeps = {
      ...r.deps,
      config: { ...r.deps.config, sweep: { idle_minutes: 1, load_fraction: 4 } },
    };
    // The busy looks before the edit paused the next look for 20 s.
    r.clock.advance(MIN);
    await sweepMachines(edited);
    r.clock.advance(MIN);
    await sweepMachines(edited);
    expect(r.stops()).toBe(1);
  });

  test("an agent or a load at the threshold in the last look stops nothing", async () => {
    for (const second of [liveWith(1, 0.1), liveWith(0, 1.0)]) {
      const r = rig({ power: running(0, 1) });
      r.state.live = [liveWith(0, 0.1), second];
      r.clock.advance(10 * MIN);
      await r.poll();
      expect(r.stops()).toBe(0);
      expect(r.record()).toMatchObject({ state: "running", idle_polls: 0 });
    }
  });

  test("a reply without the new fields is a parse failure and never stops the machine", async () => {
    const transport = sequencedTransport([ran(0, '{"result":"ok","sessions":[]}\n')]);
    const client = workerClient(transport);
    const res = await client.live("vm");
    expect(!res.ok && res.error.kind).toBe("bad-reply");
    const r = rig({ power: running(0, 0) });
    const deps: SweepDeps = { ...r.deps, worker: { live: client.live, status: client.status } };
    r.clock.advance(10 * MIN);
    for (let i = 0; i < 4; i++) await sweepMachines(deps);
    expect(r.stops()).toBe(0);
  });
});

test("independent machine power checks start together", async () => {
  const r = rig({
    machines: { vm: { slots: 1, provider: gce("vm1") }, vm2: { slots: 1, provider: gce("vm2") } },
  });
  const calls: string[] = [];
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const deps: SweepDeps = {
    ...r.deps,
    providers: (config) => ({
      async status() {
        calls.push(config.instance);
        await gate;
        return ok({ state: "stopped", raw: "STOPPED" });
      },
      async start() {
        return ok(undefined);
      },
      async stop() {
        return ok(undefined);
      },
      async identity() {
        return ok({ id: "unused", probe: ["true"] });
      },
    }),
  };
  const mod = await import("../../../src/machines/sweep.ts");
  const pending = mod.sweepMachines(deps);
  await Promise.resolve();
  expect(calls).toEqual(["vm1", "vm2"]);
  release?.();
  await pending;
});
