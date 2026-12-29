import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { ProviderConfig } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { ensureRunning } from "../../../src/machines/ensure.ts";
import { sweepMachines } from "../../../src/machines/sweep.ts";
import type { MachineProvider, ProviderError } from "../../../src/machines/types.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import type { WorkerClient } from "../../../src/remote/worker.ts";
import {
  describeLifecycleError,
  type LifecycleDeps,
  resumeSession,
} from "../../../src/sessions/lifecycle.ts";
import { runnerFor } from "../../../src/sessions/remote-runner.ts";
import { sessionsLock } from "../../../src/sessions/spawn.ts";
import { type DevdExec, FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { ran, sequencedTransport } from "../../helpers/fake-transport.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-0000000000a1";
const OTHER = "00000000-0000-4000-8000-0000000000a2";
const MIN = 60_000;
const SSH = { host: "vm-1", user: "dev", key: "/k" };
const GCE: ProviderConfig = { kind: "gce", project: "p", zone: "z", instance: "w1", account: "a" };
const noDevd: DevdExec = async () => {
  throw new Error("never runs devd");
};
type Resume = Awaited<ReturnType<WorkerClient["resume"]>>;
type Status = Awaited<ReturnType<WorkerClient["status"]>>;
const resumed: Resume = ok({
  result: "resumed",
  session_id: ID,
  name: "n",
  secret_hash: "a".repeat(64),
});
const unit = (result: "running" | "stopped"): Status =>
  ok({ result, session_id: ID, name: "n", handle: "h", cwd: "/" });

function rig(
  opts: {
    slots?: number;
    withProvider?: boolean;
    answers?: Parameters<typeof sequencedTransport>[0];
  } = {},
) {
  const clock = new SupervisedClock(10 * MIN);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const calls: string[] = [];
  const reports: string[] = [];
  const state: {
    startResult: Result<void, ProviderError>;
    resume: Resume;
    status: Status;
    cloud: "stopped" | "running";
    onResume: () => Promise<void>;
  } = {
    startResult: ok(undefined),
    resume: resumed,
    status: unit("stopped"),
    cloud: "stopped",
    onResume: async () => {},
  };
  const provider: MachineProvider = {
    async start() {
      calls.push("start");
      return state.startResult;
    },
    async stop() {
      calls.push("stop");
      return ok(undefined);
    },
    async identity() {
      return ok({ id: "x", probe: ["true"] });
    },
    async status() {
      return ok({ state: state.cloud, raw: state.cloud.toUpperCase() });
    },
  };
  const base = sequencedTransport(opts.answers ?? [ran(1), ran(0)], clock);
  const transport: Transport = {
    exec: (...a) => {
      calls.push("probe");
      return base.exec(...a);
    },
  };
  const unused = async () => {
    throw new Error("not used by a resume");
  };
  const worker: WorkerClient = {
    start: unused,
    // The worker's list is the record of its units: an ended unit is absent from it.
    live: async () => ok({ result: "ok", sessions: [], foreign: [], load1: 0.1, cores: 4 }),
    pane: unused,
    keys: unused,
    idle: unused,
    activity: unused,
    stop: unused,
    stopUnit: unused,
    status: async () => state.status,
    usage: async () => ok({ result: "ok", session_id: ID, usage: null }),
    buckets: async () => ok({ result: "ok", session_id: ID, buckets: null }),
    login: async () => ok({ logged_in: true }),
    resume: async () => {
      calls.push("resume");
      await state.onResume();
      return state.resume;
    },
  };
  const local = new FakeSessionRunner(noDevd);
  const ensureCalls: string[] = [];
  const slotTakes: string[] = [];
  const realEnsure = (alias: string) => ensureRunning({ alias, provider, transport, store, clock });
  const add = (
    id: string,
    name: string,
    card: string,
    status: "gone" | "running" = "gone",
    machine = "w1",
  ) => {
    store.insertSession({
      session_id: id,
      name,
      role: "engineer",
      card_id: card,
      project: "p1",
      machine,
      runtime: "claude",
      handle: "h",
      cwd: `/remote/wt/${card}`,
      status: "running",
      started_at: clock.now(),
    });
    if (status === "gone") store.recordSessionExit(id, null);
  };
  const lockDir = join(tempDir(), "locks");
  const noEnsure = (): LifecycleDeps => {
    const { ensure: _e, ...rest } = deps();
    return rest;
  };
  const deps = (over: Partial<LifecycleDeps> = {}): LifecycleDeps => ({
    store,
    runner: local,
    runnerFor: (m) => runnerFor(m, worker, local),
    machines: {
      hq: { slots: 4 },
      w1: {
        slots: opts.slots ?? 2,
        ssh: SSH,
        ...(opts.withProvider === false ? {} : { provider: GCE }),
      },
    },
    clock,
    lockDir,
    rolesDir: tempDir(),
    slots: {
      take: async () => {
        slotTakes.push("take");
        return err({ kind: "full", detail: "unused" });
      },
      releaseNamed: () => {},
      serverPid: async () => null,
    },
    ensure: (alias) => {
      ensureCalls.push(alias);
      return realEnsure(alias);
    },
    report: (l) => reports.push(l),
    ...over,
  });
  const power = (state: "running" | "stopped" | "stopping", changed_at = clock.now()) =>
    store.setMachinePower({ machine: "w1", state, changed_at, idle_polls: 0 });
  return {
    slotTakes,
    noEnsure,
    clock,
    store,
    calls,
    reports,
    state,
    provider,
    add,
    deps,
    power,
    ensureCalls,
    lockDir,
    transport,
  };
}

/** A promise the test resolves itself. */
function gate() {
  let open: () => void = () => {};
  const wait = new Promise<void>((r) => {
    open = r;
  });
  return { wait, open: () => open() };
}

/** Waits for `p`, and fails the test instead of hanging when it does not settle in 30 s. */
async function within<T>(p: Promise<T>, clock: SupervisedClock): Promise<T> {
  let cancel: () => void = () => {};
  const late = new Promise<never>((_, reject) => {
    cancel = clock.timer(30_000, () => reject(new Error("a test gate did not open")));
  });
  try {
    return await Promise.race([p, late]);
  } finally {
    cancel();
  }
}

const req = (session = ID) => ({ session, message: "go", env: {} });
const reason = (r: Awaited<ReturnType<typeof resumeSession>>) =>
  r.ok ? "" : describeLifecycleError(r.error);

describe("resume starts a stopped machine", () => {
  test("start, one failed probe, one answered probe, then the runner", async () => {
    const t = rig();
    t.add(ID, "eng:MOX-9", "MOX-9");
    t.power("stopped");
    const res = await resumeSession(req(), t.deps());
    expect(res.ok).toBe(true);
    expect(t.calls).toEqual(["start", "probe", "probe", "resume"]);
    const row = t.store.getSession(ID);
    expect(row?.status).toBe("running");
    expect(row?.resumed_at).not.toBeNull();
    expect(t.reports).toEqual(["starting machine w1", "machine w1 answers"]);
    expect(t.store.activeSpawnIntents("w1")).toEqual([]);
  });

  test("without ensure the runner is called directly", async () => {
    const t = rig();
    t.add(ID, "eng:MOX-9", "MOX-9");
    t.power("stopped");
    const res = await resumeSession(req(), t.noEnsure());
    expect(res.ok).toBe(true);
    expect(t.calls).toEqual(["resume"]);
  });

  test("a machine that takes no new Engineers resumes its own, until its slots are full", async () => {
    const t = rig({ slots: 1 });
    const base = t.deps();
    const noNew: LifecycleDeps = {
      ...base,
      machines: { hq: { slots: 4 }, w1: { slots: 1, ssh: SSH, provider: GCE, engineers: false } },
    };
    t.add(ID, "eng:MOX-9", "MOX-9");
    t.power("running");
    const res = await resumeSession(req(), noNew);
    expect(reason(res)).toBe("");
    expect(res.ok).toBe(true);
    expect(t.store.getSession(ID)?.status).toBe("running");
    t.add(OTHER, "eng:MOX-8", "MOX-8", "running");
    t.store.recordSessionExit(ID, null);
    const full = await resumeSession(req(), noNew);
    expect(reason(full)).toContain("w1: full");
  });

  test("a failed start refuses and leaves everything", async () => {
    const t = rig();
    t.add(ID, "eng:MOX-9", "MOX-9");
    t.power("stopped");
    const m1 = t.store.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: "eng:MOX-9",
      text: "one",
    });
    const m2 = t.store.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: ID,
      text: "two",
    });
    t.state.startResult = err({ kind: "failed", exitCode: 1, detail: "quota exceeded" });
    const before = t.store.getSession(ID);
    const res = await resumeSession({ ...req(), clearInbox: true }, t.deps());
    expect(reason(res)).toContain("could not start:");
    expect(reason(res)).toContain("quota exceeded");
    expect(t.calls).toEqual(["start"]);
    expect(t.store.getSession(ID)?.status).toBe("gone");
    expect(t.store.getSession(ID)?.resumed_at).toBe(before?.resumed_at ?? null);
    expect(t.store.pendingMessages(["eng:MOX-9", ID]).map((m) => m.id)).toEqual([m1, m2]);
    expect(t.slotTakes).toEqual([]);
    expect(t.store.activeSpawnIntents("w1")).toEqual([]);
  });

  test("a machine that never answers refuses after 180 s", async () => {
    const t = rig({ answers: [ran(1)] });
    t.add(ID, "eng:MOX-9", "MOX-9");
    t.power("stopped");
    const res = await resumeSession(req(), t.deps());
    expect(reason(res)).toContain("did not answer within 180 s");
    expect(t.calls).not.toContain("resume");
    expect(t.store.getSession(ID)?.status).toBe("gone");
    expect(t.store.activeSpawnIntents("w1")).toEqual([]);
  });
});

/** Two polls of the sweep on `w1`, which the cloud reports running and idle; true when it stopped it. */
async function sweptStop(t: ReturnType<typeof rig>): Promise<boolean> {
  const before = t.calls.filter((c) => c === "stop").length;
  const deps = {
    config: { machines: { w1: { slots: 2, ssh: SSH, provider: GCE } }, sweep: { idle_minutes: 1 } },
    store: t.store,
    clock: t.clock,
    providers: () => t.provider,
    logger: new MemoryLogger(t.clock),
    worker: {
      live: async (): ReturnType<WorkerClient["live"]> =>
        ok({ result: "ok", sessions: [], foreign: [], load1: 0, cores: 4 }),
      status: async () => unit("stopped"),
    },
    lockDir: tempDir(),
    warn: () => {},
  };
  await sweepMachines(deps);
  await sweepMachines(deps);
  return t.calls.filter((c) => c === "stop").length > before;
}

/** A machine the cloud reports running, with its grace over and an idle count at the limit. */
function idleExpired(t: ReturnType<typeof rig>) {
  t.state.cloud = "running";
  t.store.setMachinePower({
    machine: "w1",
    state: "running",
    changed_at: 0,
    idle_polls: 5,
    idle_since: 0,
  });
}

describe("lock and intent lifetime", () => {
  test("the sweep stops this idle machine when no resume holds it", async () => {
    const t = rig();
    idleExpired(t);
    expect(await sweptStop(t)).toBe(true);
  });

  test("the lock is free and the sweep is held off through the start and the runner", async () => {
    const t = rig();
    t.add(ID, "eng:MOX-9", "MOX-9");
    idleExpired(t);
    const ensureGate = gate();
    const inEnsure = gate();
    const resumeGate = gate();
    const inResume = gate();
    let entered = false;
    t.state.onResume = async () => {
      inResume.open();
      await resumeGate.wait;
    };
    const pending = resumeSession(
      req(),
      t.deps({
        ensure: async () => {
          entered = true;
          inEnsure.open();
          await ensureGate.wait;
          return ok(undefined);
        },
      }),
    );
    try {
      await within(Promise.race([inEnsure.wait, inResume.wait, pending]), t.clock);
      expect(entered).toBe(true);
      const free = await sessionsLock({ lockDir: t.lockDir, clock: t.clock });
      expect(free.ok).toBe(true);
      if (free.ok) free.value.release();
      expect(t.store.activeSpawnIntents("w1")).toHaveLength(1);
      expect(await sweptStop(t)).toBe(false);
      ensureGate.open();
      await within(Promise.race([inResume.wait, pending]), t.clock);
      expect(t.calls).toContain("resume");
      expect(t.store.activeSpawnIntents("w1")).toHaveLength(1);
      expect(await sweptStop(t)).toBe(false);
    } finally {
      ensureGate.open();
      resumeGate.open();
      await pending.catch(() => null);
    }
    expect((await pending).ok).toBe(true);
    expect(t.store.activeSpawnIntents("w1")).toEqual([]);
  });

  test("a lock that cannot be taken still removes the intent", async () => {
    const t = rig();
    t.add(ID, "eng:MOX-9", "MOX-9");
    t.power("stopped");
    const held = await sessionsLock({ lockDir: t.lockDir, clock: t.clock });
    expect(held.ok).toBe(true);
    const res = await resumeSession(req(), t.deps());
    expect(!res.ok && res.error.kind).toBe("lock");
    expect(t.store.activeSpawnIntents("w1")).toEqual([]);
    if (held.ok) held.value.release();
  });

  test("two resumes of one session use two intents; one failing keeps the other", async () => {
    const t = rig();
    t.add(ID, "eng:MOX-9", "MOX-9");
    idleExpired(t);
    const ensureGate = gate();
    const inEnsure = gate();
    let entered = false;
    const waiting = resumeSession(
      req(),
      t.deps({
        ensure: async () => {
          entered = true;
          inEnsure.open();
          await ensureGate.wait;
          return ok(undefined);
        },
      }),
    );
    try {
      await within(Promise.race([inEnsure.wait, waiting]), t.clock);
      expect(entered).toBe(true);
      const failing = await resumeSession(
        req(),
        t.deps({ ensure: async () => err("machine w1: could not start: boom") }),
      );
      expect(failing.ok).toBe(false);
      expect(t.store.activeSpawnIntents("w1")).toHaveLength(1);
      expect(await sweptStop(t)).toBe(false);
    } finally {
      ensureGate.open();
      await waiting.catch(() => null);
    }
    expect(t.store.activeSpawnIntents("w1")).toEqual([]);
  });
});

describe("which rows start a machine", () => {
  test("a refused gone row starts nothing; the retry after a slot frees does", async () => {
    const t = rig({ slots: 1 });
    t.add(ID, "eng:MOX-9", "MOX-9");
    t.add(OTHER, "eng:MOX-10", "MOX-10", "running");
    t.power("stopped");
    const first = await resumeSession(req(), t.deps());
    expect(reason(first)).toContain("no machine has a free slot");
    expect(t.ensureCalls).toEqual([]);
    expect(t.calls).toEqual([]);
    t.store.recordSessionExit(OTHER, null);
    const second = await resumeSession(req(), t.deps());
    expect(second.ok).toBe(true);
    expect(t.calls.slice(0, 1)).toEqual(["start"]);
    expect(t.calls.at(-1)).toBe("resume");
  });

  test("the target stays the session resolved before the start", async () => {
    const t = rig();
    t.add(ID, "eng:MOX-9", "MOX-9");
    t.power("running", 0);
    const res = await resumeSession(
      req("eng:MOX-9"),
      t.deps({
        ensure: async () => {
          t.add(OTHER, "eng:MOX-9", "MOX-9");
          return ok(undefined);
        },
      }),
    );
    expect(res.ok).toBe(true);
    expect(t.store.getSession(ID)?.status).toBe("running");
    expect(t.store.getSession(OTHER)?.status).toBe("gone");
  });

  test("a running row on a running machine calls ensure zero times", async () => {
    const t = rig();
    t.add(ID, "eng:MOX-9", "MOX-9", "running");
    t.power("running");
    t.state.status = unit("running");
    const res = await resumeSession(req(), t.deps());
    expect(res.ok).toBe(false);
    expect(t.ensureCalls).toEqual([]);
  });

  test("a running row on a stopped machine wakes it, then records the exit and resumes", async () => {
    const t = rig();
    t.add(ID, "eng:MOX-9", "MOX-9", "running");
    t.power("stopped");
    const res = await resumeSession(req(), t.deps());
    expect(res.ok).toBe(true);
    expect(t.ensureCalls).toEqual(["w1"]);
    expect(t.store.getSession(ID)?.status).toBe("running");
  });

  test("a running row whose unit is alive is refused, the machine stays started", async () => {
    const t = rig();
    t.add(ID, "eng:MOX-9", "MOX-9", "running");
    t.power("stopped");
    t.state.status = unit("running");
    const res = await resumeSession(req(), t.deps());
    expect(res.ok).toBe(false);
    expect(t.ensureCalls).toEqual(["w1"]);
    expect(t.calls).not.toContain("resume");
  });

  test("hq and a machine with no provider block call ensure zero times", async () => {
    const hq = rig();
    hq.add(ID, "eng:MOX-9", "MOX-9", "gone", "hq");
    await resumeSession(req(), hq.deps());
    expect(hq.ensureCalls).toEqual([]);
    const plain = rig({ withProvider: false });
    plain.add(ID, "eng:MOX-9", "MOX-9");
    plain.power("stopped");
    const res = await resumeSession(req(), plain.deps());
    expect(res.ok).toBe(true);
    expect(plain.ensureCalls).toEqual([]);
  });

  test.each<"gone" | "running">(["gone", "running"])(
    "a stopping machine refuses a %s row",
    async (status) => {
      const t = rig({ slots: 1 });
      t.add(ID, "eng:MOX-9", "MOX-9", status);
      if (status === "gone") t.add(OTHER, "eng:MOX-10", "MOX-10", "running");
      t.power("stopping");
      const res = await resumeSession(req(), t.deps());
      expect(reason(res)).toContain("which is being stopped; resume again when it is down");
      expect(t.calls).toEqual([]);
      expect(t.ensureCalls).toEqual([]);
    },
  );
});

describe("wakeForRow", () => {
  test("starts the machine and holds an intent until release", async () => {
    const t = rig();
    t.add(ID, "eng:MOX-9", "MOX-9");
    t.power("stopped");
    const row = t.store.getSession(ID);
    if (row === null) throw new Error("row");
    // Loaded here, so a base without it fails this test by assertion and not the file by import.
    const mod = await import("../../../src/sessions/lifecycle.ts");
    expect(mod.wakeForRow).toBeDefined();
    const woken = await mod.wakeForRow(row, t.deps());
    expect(woken.ok).toBe(true);
    expect(t.calls).toEqual(["start", "probe", "probe"]);
    expect(t.store.activeSpawnIntents("w1")).toHaveLength(1);
    if (woken.ok) woken.value.release();
    expect(t.store.activeSpawnIntents("w1")).toEqual([]);
  });
});
