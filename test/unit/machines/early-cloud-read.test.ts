import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import * as sessionCommands from "../../../src/cli/sessions.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { ProviderConfig } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import * as sweeper from "../../../src/machines/sweep.ts";
import { passCloud, sweepMachines } from "../../../src/machines/sweep.ts";
import type {
  MachineProvider,
  ProviderFactory,
  ProviderStatus,
} from "../../../src/machines/types.ts";
import type { WorkerClient } from "../../../src/remote/worker.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const START = 100 * MIN;
const provider: ProviderConfig = {
  kind: "gce",
  project: "p",
  zone: "z",
  instance: "vm1",
  account: "a@b.c",
};
const machines = { vm: { slots: 1, ssh: { host: "h", user: "u", key: "/k" }, provider } };

function rig(listed: () => Promise<ProviderStatus[]>) {
  const clock = new FakeClock(START);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  store.setMachinePower({ machine: "vm", state: "running", changed_at: START, idle_polls: 0 });
  const calls = { list: 0, single: 0 };
  const machine: MachineProvider = {
    async start() {
      return ok(undefined);
    },
    async stop() {
      return ok(undefined);
    },
    async identity() {
      return ok({ id: "x", probe: ["true"] });
    },
    async status() {
      calls.single++;
      return ok({ state: "running", raw: "RUNNING" });
    },
  };
  const providers: ProviderFactory = Object.assign(() => machine, {
    statuses: async () => {
      calls.list++;
      return listed();
    },
  });
  const fail = async (): Promise<never> => {
    throw new Error("no worker");
  };
  const client: WorkerClient = {
    status: fail,
    activity: fail,
    idle: fail,
    usage: fail,
    buckets: fail,
    pane: fail,
    login: fail,
    start: fail,
    resume: fail,
    stop: fail,
    keys: fail,
    stopUnit: fail,
    live: fail,
  };
  const logger = new MemoryLogger(clock);
  const SESSION = "00000000-0000-4000-8000-000000000001";
  store.insertSession({
    session_id: SESSION,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "vm",
    runtime: "claude",
    handle: "unit",
    cwd: "/r",
    status: "running",
    started_at: 1,
  });
  const done = (stdout: string): Result<RunOutput, RunError> =>
    ok({
      pid: 1,
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout,
      stderr: "",
      truncated: false,
      durationMs: 1,
    });
  // The unit of the session is alive on the machine.
  const runner = createClaudeRunner({
    clock,
    logger,
    lockDir: tempDir(),
    model: "m",
    env: { HOME: tempDir() },
    sandbox: { passed: false },
    procDir: tempDir(),
    exec: async (req: RunRequest) =>
      req.cmd === "tmux" ? done("s: 1 windows\n") : done("active\n"),
  });
  const warnings: string[] = [];
  const sweep = (cloud: ReturnType<typeof passCloud>) =>
    sweepMachines({
      config: { machines, sweep: { idle_minutes: 15 } },
      store,
      clock,
      providers,
      cloud,
      logger,
      worker: client,
      runnerFor: () => runner,
      lockDir: tempDir(),
      warn: (l) => warnings.push(l),
    });
  const cloudOf = () => passCloud({ machines }, providers, { clock, logger, store });
  return {
    session: () => store.getSession(SESSION),
    clock,
    store,
    calls,
    sweep,
    cloudOf,
    warnings,
    providers,
  };
}

afterEach(() => {
  mock.restore();
});

describe("the early cloud read", () => {
  test("one read starts before the first stage; the pass waits only when the sweep needs it", async () => {
    let release: (s: ProviderStatus[]) => void = () => undefined;
    const r = rig(() => new Promise((res) => (release = res)));
    const cloud = r.cloudOf();
    void cloud();
    expect(r.calls.list).toBe(1);
    // A first stage runs and ends while the read is open.
    let stageDone = false;
    await (async () => {
      stageDone = true;
    })();
    expect(stageDone).toBe(true);
    let swept = false;
    const sweep = r.sweep(cloud).then(() => {
      swept = true;
    });
    await Promise.resolve();
    expect(swept).toBe(false);
    release([{ state: "running", raw: "RUNNING" }]);
    await sweep;
    expect(r.calls.list).toBe(1);
    expect(r.calls.single).toBe(0);
  });

  test("a record that changed after the read began is asked for alone", async () => {
    let release: (s: ProviderStatus[]) => void = () => undefined;
    const r = rig(() => new Promise((res) => (release = res)));
    r.store.setMachinePower({ machine: "vm", state: "stopped", changed_at: START, idle_polls: 0 });
    const cloud = r.cloudOf();
    void cloud();
    r.store.setMachinePower({
      machine: "vm",
      state: "running",
      changed_at: START + 1,
      idle_polls: 0,
    });
    release([{ state: "stopped", raw: "TERMINATED" }]);
    await r.sweep(cloud);
    expect(r.calls.list).toBe(1);
    expect(r.calls.single).toBe(1);
    expect(r.store.getMachinePower("vm")?.state).toBe("running");
    expect(r.session()?.status).toBe("running");
  });

  test("a failed early read ends with no rejection and each machine is asked alone", async () => {
    const r = rig(async () => {
      throw new Error("cloud down");
    });
    const cloud = r.cloudOf();
    void cloud();
    await r.sweep(cloud);
    expect(r.calls.list).toBe(1);
    expect(r.calls.single).toBe(1);
  });

  test("a config with no provider starts no read", async () => {
    const r = rig(async () => []);
    const cloud = passCloud({ machines: { vm: { slots: 1 } } }, r.providers, {
      clock: r.clock,
      logger: new MemoryLogger(r.clock),
      store: r.store,
    });
    expect((await cloud()).size).toBe(0);
    expect(r.calls.list).toBe(0);
  });
});

describe("the real poll pass", () => {
  test("the first stage starts and ends while the list is held, and the sweep reuses the one read", async () => {
    const home = tempDir();
    mkdirSync(join(home, ".devd"));
    const config = {
      claude_model: "m",
      machines: { vm: machines.vm },
      connections: {
        c1: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "KEY_C1",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { p1: { repo: "/r/o/one", connection: "c1" } },
    };
    writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
    const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock(START));
    if (!opened.ok) throw new Error("store");
    // A stopped machine is not reached over ssh, so the pass runs with no network.
    opened.value.setMachinePower({ machine: "vm", state: "stopped", changed_at: 1, idle_polls: 0 });
    opened.value.close();
    const states = ["Todo", "In Progress", "In Review", "Done"].map((n) => ({ id: n, name: n }));
    const { factory } = fakeFactory({ c1: new FakeTracker(states) });
    let release: (s: ProviderStatus[]) => void = () => undefined;
    let lists = 0;
    let singles = 0;
    const machine: MachineProvider = {
      async start() {
        return ok(undefined);
      },
      async stop() {
        return ok(undefined);
      },
      async identity() {
        return ok({ id: "x", probe: ["true"] });
      },
      async status() {
        singles++;
        return ok({ state: "stopped", raw: "TERMINATED" });
      },
    };
    const providers: ProviderFactory = Object.assign(() => machine, {
      statuses: () => {
        lists++;
        return new Promise<ProviderStatus[]>((res) => {
          release = res;
        });
      },
    });
    const deps: CliDeps = {
      clock: new FakeClock(START),
      env: { HOME: home, KEY_C1: "k" },
      cwd: "/nonexistent",
      out: () => {},
      err: () => {},
      which: (c) => (c === "claude" ? "/bin/claude" : null),
      probe: fakeProbe(),
      tracker: factory,
      providers,
      reviewer: () => {
        throw new Error("a poll never reaches a reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => new StubRunner(),
      git: gitRunner,
      codeHost: () => {
        throw new Error("a poll never ships");
      },
      readStdin: async () => "",
    };
    const seen = { started: false, ended: false, listsAtEnd: -1 };
    spyOn(sessionCommands, "projectStages").mockImplementation(async () => {
      seen.started = true;
      seen.listsAtEnd = lists;
      seen.ended = true;
    });
    const swept: string[] = [];
    const actualSweep = sweepMachines;
    spyOn(sweeper, "sweepMachines").mockImplementation(async (d) => {
      swept.push("start");
      await actualSweep(d);
      swept.push("end");
    });
    let code: number | undefined;
    const run = main(["poll"], deps).then((c) => {
      code = c;
    });
    for (let i = 0; i < 50 && !seen.ended; i++) await new Promise<void>((r) => setImmediate(r));
    // The first stage ended and the list is open: the pass did not wait for it.
    expect(seen.ended).toBe(true);
    expect(seen.listsAtEnd).toBe(1);
    expect(code).toBeUndefined();
    release([{ state: "stopped", raw: "TERMINATED" }]);
    for (let i = 0; i < 100 && code === undefined; i++)
      await new Promise<void>((r) => setImmediate(r));
    await run;
    expect(code).toBe(0);
    // The sweep ran on the held read: one list call in all, and no call for the machine alone.
    expect(swept).toEqual(["start", "end"]);
    expect(lists).toBe(1);
    expect(singles).toBe(0);
  });
});
