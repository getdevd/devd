import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { ProviderConfig } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { createReach } from "../../../src/machines/reach.ts";
import * as sweep from "../../../src/machines/sweep.ts";
import type {
  MachineProvider,
  ProviderFactory,
  ProviderStatus,
} from "../../../src/machines/types.ts";
import type { WorkerClient } from "../../../src/remote/worker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const START = 100 * MIN;
const ALIASES = ["vm1", "vm2", "vm3"];
const SSH = { host: "vm.tail.net", user: "dev", key: "/keys/id" };
const cfg = (alias: string): ProviderConfig => ({
  kind: "gce",
  project: "p",
  zone: "z",
  instance: alias,
  account: "a@b.c",
});
const machines = Object.fromEntries(
  ALIASES.map((a) => [a, { slots: 1, ssh: SSH, provider: cfg(a) }]),
);

/** Three idle workers; `busy` names one that lists a session. `log` has every start and end. */
async function run(opts: { busy?: string; shared: boolean }) {
  const clock = new FakeClock(START);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const log: string[] = [];
  const stops: string[] = [];
  const busyList = [{ session_id: "11111111-1111-4111-8111-111111111111", name: "n" }];
  const single = (verb: string) => async () => {
    throw new Error(`the test does not script ${verb}`);
  };
  const worker: WorkerClient = {
    status: single("status"),
    activity: single("activity"),
    idle: single("idle"),
    usage: single("usage"),
    buckets: single("buckets"),
    pane: single("pane"),
    login: single("login"),
    start: single("start"),
    resume: single("resume"),
    stop: single("stop"),
    keys: single("keys"),
    stopUnit: single("stopUnit"),
    live: async (alias): ReturnType<WorkerClient["live"]> => {
      log.push(`start ${alias}`);
      // A read that is made one after another ends before the next one starts.
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
      log.push(`end ${alias}`);
      const sessions = opts.busy === alias ? busyList : [];
      return ok({ result: "ok", sessions, foreign: [], load1: 0.1, cores: 4 });
    },
  };
  const listCalls: number[] = [];
  const describeCalls: string[] = [];
  const machineOf = (c: ProviderConfig): MachineProvider => ({
    async start() {
      return ok(undefined);
    },
    async stop() {
      stops.push(c.instance);
      return ok(undefined);
    },
    async identity() {
      return ok({ id: "x", probe: ["true"] });
    },
    async status() {
      return ok({ state: "running", raw: "RUNNING" });
    },
  });
  const providers: ProviderFactory = Object.assign((c: ProviderConfig) => machineOf(c), {
    statuses: async (configs: readonly ProviderConfig[]) => {
      listCalls.push(configs.length);
      return configs.map(
        (): ProviderStatus => ({ state: "running", raw: "RUNNING", ip: "10.0.0.1" }),
      );
    },
  });
  for (const a of ALIASES)
    store.setMachinePower({
      machine: a,
      state: "running",
      changed_at: START - 60 * MIN,
      idle_polls: 0,
      idle_since: START - 40 * MIN,
    });
  const config = { machines, sweep: { idle_minutes: 15 } };
  const deps = { clock, logger: new MemoryLogger(clock) };
  // The shared read is built by the sweep module; code without it has none.
  const cloud =
    opts.shared && "passCloud" in sweep ? sweep.passCloud(config, providers, deps) : undefined;
  // The session check of the pass reads the states of the machines first.
  const reach = createReach({
    machines,
    clock,
    logger: deps.logger,
    listed: cloud,
    exec: async (req) => {
      describeCalls.push((req.args ?? []).join(" "));
      return ok({
        pid: 1,
        exitCode: 1,
        signal: null,
        timedOut: false,
        stdout: "",
        stderr: "",
        truncated: false,
        durationMs: 0,
      });
    },
  });
  const pass = reach.begin();
  for (const a of ALIASES) await pass.read(a);
  await sweep.sweepMachines({
    config,
    store,
    clock,
    providers,
    cloud,
    logger: deps.logger,
    worker,
    outside: {
      read: async () => ok({ load1: 0.1, tmux_sessions: 0, users: [], agents: [], builds: [] }),
    },
    lockDir: tempDir(),
    warn: () => undefined,
  });
  return {
    log,
    stops,
    listCalls,
    describeCalls,
    power: ALIASES.map((a) => store.getMachinePower(a)?.state),
  };
}

describe("the instance and worker reads of a pass", () => {
  test("all worker reads start before one answers, and the stop decisions are kept", async () => {
    const r = await run({ shared: true });
    const firstEnd = r.log.findIndex((l) => l.startsWith("end"));
    expect(r.log.slice(0, firstEnd).filter((l) => l.startsWith("start"))).toHaveLength(3);
    expect(r.stops).toEqual(ALIASES);
  });

  test("a busy worker is not stopped, the others are", async () => {
    const r = await run({ shared: true, busy: "vm2" });
    expect(r.stops).toEqual(["vm1", "vm3"]);
    expect(r.power[1]).toBe("running");
  });

  test("the session check and the sweep make one instance-state read, and no describe", async () => {
    const r = await run({ shared: true });
    expect(r.listCalls).toEqual([3]);
    expect(r.describeCalls).toEqual([]);
  });

  test("without the shared read the check describes each instance and the sweep lists again", async () => {
    const r = await run({ shared: false });
    expect(r.describeCalls).toHaveLength(3);
    expect(r.listCalls).toEqual([3]);
  });
});
