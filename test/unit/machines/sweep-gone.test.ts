import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { acquireLock } from "../../../src/core/locks.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import type { SweepDeps } from "../../../src/machines/sweep.ts";
import type { MachineProvider } from "../../../src/machines/types.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import { placeEngineer } from "../../../src/sessions/place.ts";
import type { SessionError } from "../../../src/sessions/runner.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SSH = { host: "vm.tail.net", user: "dev", key: "/keys/id" };
const ID = "00000000-0000-4000-8000-000000000001";
const MACHINES: NonNullable<SweepDeps["config"]["machines"]> = {
  vm: {
    slots: 1,
    ssh: SSH,
    repos: { p1: ["/r"] },
    provider: { kind: "gce", project: "p", zone: "z", instance: "i", account: "a@b.c" },
  },
};

const out = (over: Partial<RunOutput>): Result<RunOutput, RunError> =>
  ok({
    pid: 1,
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: "",
    stderr: "",
    truncated: false,
    durationMs: 1,
    ...over,
  });

type Tmux = "server" | "no-server" | "ssh-error" | "timeout";

function tmuxReply(tmux: Tmux): Result<RunOutput, RunError> {
  if (tmux === "server") return out({ stdout: "s: 1 windows\n" });
  if (tmux === "no-server")
    return out({ exitCode: 1, stderr: "no server running on /run/tmux/default\n" });
  if (tmux === "timeout") return out({ exitCode: null, timedOut: true });
  return out({ exitCode: 255, stderr: "ssh: connect to host vm: Connection refused\n" });
}

/** One sweep pass over one machine and one running row; no timers, no real call. */
function rig(opts: {
  cloud: "running" | "stopped";
  recorded: "running" | "stopped";
  tmux: Tmux;
  statusFails?: boolean;
  pending?: boolean;
  onCloudStatus?: (store: Store) => void;
  onStatus?: (store: Store, count: number) => void;
  onStop?: (store: Store) => boolean;
  onCommit?: (store: Store) => void;
  abandoned?: () => boolean;
}) {
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  store.setMachinePower({
    machine: "vm",
    state: opts.recorded,
    changed_at: 0,
    idle_polls: 0,
    idle_since: null,
  });
  const row: NewSession = {
    session_id: ID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "vm",
    runtime: opts.pending ? "remote" : "claude",
    handle: opts.pending ? "pending" : "unit",
    cwd: "/r",
    status: "running",
    started_at: 1,
  };
  insertOpen(store, row);
  const provider: MachineProvider = {
    async start() {
      return ok(undefined);
    },
    async stop() {
      return ok(undefined);
    },
    async identity() {
      return ok({ id: "unused", probe: ["true"] });
    },
    async status() {
      opts.onCloudStatus?.(store);
      return ok({ state: opts.cloud, raw: opts.cloud.toUpperCase() });
    },
  };
  const logger = new MemoryLogger(clock);
  const runner = createClaudeRunner({
    clock,
    logger,
    lockDir: tempDir(),
    // An empty process table, so a stop does not read the host's /proc (absent on macOS).
    procDir: tempDir(),
    model: "m",
    env: { HOME: tempDir() },
    sandbox: { passed: false },
    exec: async (req: RunRequest) =>
      req.cmd === "tmux"
        ? tmuxReply(opts.tmux)
        : opts.statusFails
          ? out({ exitCode: 255, stderr: "ssh failed" })
          : out({ stdout: "active\n" }),
  });
  let reads = 0;
  let stops = 0;
  const monitored = {
    ...runner,
    status: async (...args: Parameters<typeof runner.status>) => {
      const result = await runner.status(...args);
      opts.onStatus?.(store, ++reads);
      return result;
    },
    stop: async (...args: Parameters<typeof runner.stop>) => {
      stops++;
      if (opts.onStop?.(store) === false)
        return err<SessionError>({ kind: "stop-failed", detail: "failed" });
      return runner.stop(...args);
    },
  };
  if (opts.onCommit) {
    const atomically = store.atomically.bind(store);
    let called = false;
    store.atomically = <T>(fn: () => T): T => {
      if (!called) {
        called = true;
        opts.onCommit?.(store);
      }
      return atomically(fn);
    };
  }
  const deps: SweepDeps = {
    config: {
      machines: MACHINES,
      connections: {},
      sweep: { idle_minutes: 1000 },
    },
    store,
    clock,
    providers: () => provider,
    logger,
    runnerFor: () => monitored,
    abandoned: opts.abandoned,
    worker: {
      async live() {
        return ok({ result: "ok", sessions: [], foreign: [], load1: 0.1, cores: 4 });
      },
      async status() {
        return err({ kind: "no-answer", detail: "no answer" });
      },
    },
    lockDir: tempDir(),
    warn: () => {},
  };
  const pass = async () => {
    const mod = await import("../../../src/machines/sweep.ts").catch(() => null);
    expect(mod?.sweepMachines).toBeDefined();
    if (mod === null) throw new Error("unreachable");
    const work = mod.sweepMachines(deps);
    let over = false;
    const finished = work.finally(() => {
      over = true;
    });
    for (let i = 0; i < 50 && !over; i++) {
      await new Promise((resolve) => setImmediate(resolve));
      clock.advance(5_000);
    }
    if (!over) throw new Error("sweep did not settle");
    await finished;
  };
  const state = () => store.getSession(ID)?.status;
  return { store, pass, state, runner, clock, lockDir: deps.lockDir, stops: () => stops };
}

describe("the sweep marks rows gone", () => {
  const powers: ("running" | "stopped")[] = ["running", "stopped"];
  test.each(powers)("a pending start stays reserved when the machine reports %s", async (cloud) => {
    const r = rig({ cloud, recorded: cloud, tmux: "no-server", pending: true });
    await r.pass();
    expect(r.store.getSession(ID)?.status).toBe("running");
    expect(r.store.getSession(ID)?.handle).toBe("pending");
  });

  test("stopped power observed during a pending start cannot mark a newly confirmed handle unreachable", async () => {
    const r = rig({ cloud: "stopped", recorded: "stopped", tmux: "no-server", pending: true });
    const confirm = () => r.store.fillSession(ID, { handle: "confirmed-unit", cwd: "/r" });
    const markUnreachable = r.store.markSessionUnreachable.bind(r.store);
    r.store.markSessionUnreachable = (id, facts) => {
      confirm();
      return markUnreachable(id, facts);
    };
    await r.pass();
    if (r.store.getSession(ID)?.handle === "pending") confirm();
    expect(r.store.getSession(ID)?.handle).toBe("confirmed-unit");
    expect(r.state()).toBe("running");
  });

  test("does not clean an unrelated done HQ unit", async () => {
    const r = rig({ cloud: "stopped", recorded: "stopped", tmux: "server" });
    const id = "00000000-0000-4000-8000-000000000002";
    insertOpen(r.store, {
      session_id: id,
      name: "eng:A-2",
      role: "engineer",
      card_id: "A-2",
      project: "p1",
      machine: "hq",
      runtime: "claude",
      handle: "hq-unit",
      cwd: "/r",
      status: "running",
      started_at: 1,
    });
    r.store.recordSessionExit(id, "done");
    await r.pass();
    expect(r.state()).toBe("gone");
    expect(r.stops()).toBe(0);
  });

  test("a row on a VM recorded stopped is gone", async () => {
    const r = rig({ cloud: "stopped", recorded: "stopped", tmux: "server" });
    await r.pass();
    expect(r.state()).toBe("gone");
  });

  test("a row whose unit is active and whose tmux server is missing is gone", async () => {
    const r = rig({ cloud: "running", recorded: "running", tmux: "no-server" });
    const ref = {
      sessionId: ID,
      name: "eng:A-1",
      runtime: "claude",
      handle: "unit",
      startedAtMs: 1,
    };
    expect(await r.runner.status(ref)).toEqual(ok("no-pane"));
    await r.pass();
    expect(r.state()).toBe("gone");
  });

  test.each<"running" | "stopped">(["running", "stopped"])(
    "failed status on %s power",
    async (power) => {
      const r = rig({ cloud: power, recorded: power, tmux: "server", statusFails: true });
      await r.pass();
      expect(r.state()).toBe(power === "stopped" ? "gone" : "running");
    },
  );

  test.each<Tmux>(["ssh-error", "timeout"])(
    "a tmux probe with %s leaves the row running",
    async (tmux) => {
      const r = rig({ cloud: "running", recorded: "running", tmux });
      await r.pass();
      expect(r.state()).toBe("running");
    },
  );

  test("an active unit with a tmux server stays running", async () => {
    const r = rig({ cloud: "running", recorded: "running", tmux: "server" });
    await r.pass();
    expect(r.state()).toBe("running");
  });

  test("a failed no-pane stop keeps the row running", async () => {
    const r = rig({
      cloud: "running",
      recorded: "running",
      tmux: "no-server",
      onStop: () => false,
    });
    await r.pass();
    expect(r.stops()).toBe(1);
    expect(r.state()).toBe("running");
  });

  test("an abandoned pass cannot stop or record the row", async () => {
    let abandoned = false;
    const r = rig({
      cloud: "running",
      recorded: "running",
      tmux: "no-server",
      onStatus: (_s, n) => {
        if (n === 2) abandoned = true;
      },
      abandoned: () => abandoned,
    });
    await r.pass();
    expect(r.stops()).toBe(0);
    expect(r.state()).toBe("running");
  });

  test("a new attempt is not stopped or marked gone by an old pass", async () => {
    const r = rig({
      cloud: "running",
      recorded: "running",
      tmux: "no-server",
      onStatus: (store, n) => {
        if (n !== 2) return;
        store.recordSessionExit(ID, null);
        store.markSessionResumed(ID);
        store.fillSession(ID, { handle: "new-unit", cwd: "/r" });
      },
    });
    await r.pass();
    expect(r.stops()).toBe(0);
    expect(r.state()).toBe("running");
    expect(r.store.getSession(ID)?.handle).toBe("new-unit");
  });

  test("an abandoned pass cannot record a late successful stop", async () => {
    let abandoned = false;
    const r = rig({
      cloud: "running",
      recorded: "running",
      tmux: "no-server",
      abandoned: () => abandoned,
      onStop: () => {
        abandoned = true;
        return true;
      },
    });
    await r.pass();
    expect(r.stops()).toBe(1);
    expect(r.state()).toBe("running");
    expect(r.store.eventsOfKind("session.exit")).toHaveLength(0);
  });

  test("a resumed attempt survives the old stop completing", async () => {
    const r = rig({
      cloud: "running",
      recorded: "running",
      tmux: "no-server",
      onStop: (store) => {
        store.recordSessionExit(ID, null);
        store.markSessionResumed(ID);
        store.fillSession(ID, { handle: "new-unit", cwd: "/r" });
        return true;
      },
    });
    await r.pass();
    expect(r.stops()).toBe(1);
    expect(r.state()).toBe("running");
    expect(r.store.getSession(ID)?.handle).toBe("new-unit");
    expect(r.store.eventsOfKind("session.exit")).toHaveLength(1);
  });

  test("a new attempt during the provider read is not changed by its old stopped result", async () => {
    const r = rig({
      cloud: "stopped",
      recorded: "running",
      tmux: "server",
      onCloudStatus: (store) => {
        store.recordSessionExit(ID, null);
        store.markSessionResumed(ID);
        store.fillSession(ID, { handle: "new-unit", cwd: "/r" });
      },
    });
    await r.pass();
    expect(r.state()).toBe("running");
    expect(r.store.getSession(ID)?.handle).toBe("new-unit");
    expect(r.store.eventsOfKind("session.exit")).toHaveLength(1);
  });

  test("stopped proof is invalidated if power becomes running before the exit transaction", async () => {
    const r = rig({
      cloud: "stopped",
      recorded: "stopped",
      tmux: "server",
      onCommit: (store) => {
        store.setMachinePower({
          machine: "vm",
          state: "running",
          changed_at: 123,
          idle_polls: 0,
          idle_since: null,
        });
        store.markSessionReachable(ID);
      },
    });
    await r.pass();
    expect(r.store.getMachinePower("vm")?.state).toBe("running");
    expect(r.state()).toBe("running");
    expect(r.store.eventsOfKind("session.exit")).toHaveLength(0);
  });

  test("a row the sweep marked gone is a crash resume and frees its slot", async () => {
    const r = rig({ cloud: "stopped", recorded: "stopped", tmux: "server" });
    const place = () =>
      placeEngineer({
        machines: MACHINES,
        project: "p1",
        running: r.store.runningSessions(),
        reachable: new Set(["vm"]),
      });
    expect(place().ok).toBe(false);
    await r.pass();
    const row = r.store.getSession(ID);
    expect(row?.status).toBe("gone");
    expect(row?.exit_reason).toBeNull();
    expect(place().ok).toBe(true);
    const runner = new StubRunner();
    const noCall = async (): Promise<never> => {
      throw new Error("unexpected call");
    };
    const ctx: TickCtx = {
      config: { projects: { p1: { repo: "/r" } }, machines: MACHINES },
      tracker: () => {
        throw new Error("no tracker");
      },
      unlocked: (body) => body(),
      lockLost: null,
      store: r.store,
      life: {
        store: r.store,
        runner,
        runnerFor: () => runner,
        machines: MACHINES,
        clock: r.clock,
        lockDir: tempDir(),
        rolesDir: tempDir(),
      },
      version: "0",
      env: {},
      seams: {
        scan: async () => ({
          exitCode: 0,
          stdout: JSON.stringify({
            rows: [
              {
                card_id: "A-1",
                machine: "vm",
                attention: r.state() === "gone" ? "gone" : "ok",
                exit_reason: null,
              },
            ],
          }),
          stderr: "",
        }),
        raiseCap: noCall,
        spawn: noCall,
        worker: { live: noCall, stopUnit: noCall },
      },
      escalation: { to: [], afterTicks: 1 },
      tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      tally: newTally(),
      resumed: { landed: false },
      failed: false,
    };
    await produceRules("p1", ctx);
    expect(runner.resumes).toEqual([ID]);
    expect(r.store.crashResumes(ID)).toBe(1);
  });
});

test("stopped-machine detection cannot change eligibility through the admission lock", async () => {
  const r = rig({ cloud: "stopped", recorded: "stopped", tmux: "server" });
  const held = await acquireLock(
    join(r.lockDir, "spawn.lock"),
    { timeoutMs: 0 },
    { clock: r.clock },
  );
  if (!held.ok) throw new Error("test lock unavailable");
  try {
    await r.pass();
    expect(r.state()).toBe("running");
  } finally {
    held.value.release();
  }
  await r.pass();
  expect(r.state()).toBe("gone");
});
