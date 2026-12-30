import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { machineDeps } from "../../../src/cli/spawn.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { sweepMachines } from "../../../src/machines/sweep.ts";
import type { MachineProvider } from "../../../src/machines/types.ts";
import type { ExecOptions, Transport, TransportError } from "../../../src/remote/transport.ts";
import type { WorkerClient } from "../../../src/remote/worker.ts";
import { describeLifecycleError, resumeSession } from "../../../src/sessions/lifecycle.ts";
import { runnerFor } from "../../../src/sessions/remote-runner.ts";
import { spawnSession } from "../../../src/sessions/spawn.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { fakeWorker, startedReply } from "../../helpers/fake-worker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HQ = "1.2.3";
const GONE = "00000000-0000-4000-8000-0000000000a1";
const ssh = { host: "h", user: "u", key: "/k" };
const gce = {
  kind: "gce",
  project: "p",
  zone: "z",
  instance: "w1",
  account: "a",
};
const config = Config.parse({
  sweep: { idle_minutes: 1 },
  release: { repo: "o/r" },
  machines: {
    hq: { slots: 1, engineers: false },
    w1: { slots: 1, ssh, repos: { p1: ["/r/1"] }, provider: gce },
    w2: { slots: 2, ssh, repos: { p1: ["/r/1"] } },
  },
});
const machines = config.machines;

type Mode =
  | "ok"
  | "install-exit-1"
  | "install-timeout"
  | "still-old"
  | "unreachable"
  | "current"
  | "newer";

/** The wake takes 115 s of state wait, 175 s of ready wait and a 340 s install. */
const STATE_WAIT_MS = 115_000;
const READY_WAIT_MS = 175_000;
const INSTALL_MS = 340_000;

function rig(mode: Mode, version = HQ) {
  const clock = new FakeClock(5_000);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  store.setMachinePower({ machine: "w1", state: "stopped", changed_at: 0, idle_polls: 0 });
  const base: Pick<NewSession, "runtime" | "project" | "status" | "started_at"> = {
    runtime: "claude",
    project: "p1",
    status: "running",
    started_at: 1_000,
  };
  store.insertSession({
    ...base,
    session_id: "00000000-0000-4000-8000-000000000002",
    name: "eng:A-2",
    role: "engineer",
    card_id: "A-2",
    machine: "w2",
    handle: "h2",
    cwd: "/r/1/.devd/worktrees/A-2",
  });
  store.insertSession({
    ...base,
    session_id: GONE,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    machine: "w1",
    handle: "h1",
    cwd: "/r/1/.devd/worktrees/A-1",
  });
  store.recordSessionExit(GONE, null);

  const order: string[] = [];
  const argvs: string[][] = [];
  const seen: { intents: string[]; stopped: boolean } = { intents: [], stopped: true };
  let installed = false;
  let reads = 0;
  let startedAt: number | null = null;
  const provider: MachineProvider = {
    async start() {
      order.push("provider-start");
      startedAt = clock.now();
      return ok(undefined);
    },
    async stop() {
      order.push("provider-stop");
      return ok(undefined);
    },
    async identity() {
      return ok({ id: "x", probe: ["true"] });
    },
    async status() {
      if (startedAt !== null) return ok({ state: "running", raw: "RUNNING" });
      if (clock.now() < 5_000 + STATE_WAIT_MS) return ok({ state: "changing", raw: "STOPPING" });
      return ok({ state: "stopped", raw: "STOPPED" });
    },
  };
  const readW1 = () => {
    reads += 1;
    order.push("read");
    if (mode === "current") return ran(0, `${version}\n`);
    if (mode === "newer") return ran(0, "99.0.0\n");
    if (mode === "unreachable" && reads === 1)
      return err<TransportError>({ kind: "unreachable", detail: "x" });
    return ran(0, installed && mode !== "still-old" ? `${version}\n` : "0.0.1\n");
  };
  /** What a sweep does when the sync ends: the intents it sees, and whether it stops w1. */
  const sweepAtSyncEnd = async () => {
    seen.intents = store.activeSpawnIntents("w1");
    store.setMachinePower({ machine: "w1", state: "running", changed_at: 0, idle_polls: 5 });
    const sweepDeps: Parameters<typeof sweepMachines>[0] = {
      config,
      store,
      clock,
      providers: () => provider,
      logger: new MemoryLogger(clock),
      worker: {
        live: async () => ok({ result: "ok", sessions: [], foreign: [], load1: 0, cores: 4 }),
        status: async () =>
          ok({ result: "stopped", session_id: GONE, name: "n", handle: "h", cwd: "/" }),
      },
      lockDir: tempDir(),
      warn: () => {},
    };
    await sweepMachines(sweepDeps);
    await sweepMachines(sweepDeps);
    seen.stopped = order.includes("provider-stop");
  };
  const installW1 = async (argv: readonly string[], opts: ExecOptions) => {
    order.push("bash");
    argvs.push([...argv]);
    clock.advance(INSTALL_MS);
    await sweepAtSyncEnd();
    if (mode === "install-timeout")
      return err<TransportError>({ kind: "timeout", timeoutMs: opts.timeoutMs });
    if (mode === "install-exit-1") return ran(1, "", "boom\n");
    installed = true;
    return ran(0);
  };
  /** The plugin is at the version the binary has. */
  const pluginW1 = () => {
    const v =
      mode === "newer"
        ? "99.0.0"
        : mode === "current" || (installed && mode !== "still-old")
          ? version
          : "0.0.1";
    return ran(0, `  ❯ devd-next@devd-next\n    Version: ${v}\n`);
  };
  const inner: Transport = {
    async exec(machine: string, argv: readonly string[], opts: ExecOptions) {
      const onW1 = machine === "w1";
      if (argv[0] === "true") {
        const ready = startedAt !== null && clock.now() >= startedAt + READY_WAIT_MS;
        return onW1 && !ready
          ? err<TransportError>({ kind: "unreachable", detail: "down" })
          : ran(0);
      }
      if (!onW1) return ran(0, version);
      // The spawn's probe comes before the start; w1 is down then.
      if (startedAt === null) return err<TransportError>({ kind: "unreachable", detail: "down" });
      if (argv[0] === "claude") return pluginW1();
      return argv[0] === "devd" ? readW1() : installW1(argv, opts);
    },
  };
  // No gh on the worker: the install keeps its old path.
  // The read of the worker config (`sh`) is not the install: it finds no file.
  const answered = (argv: readonly string[]) =>
    argv[0] === "gh" ? ran(127) : argv[0] === "sh" ? ran(0) : null;
  const transport: Transport = {
    exec: (m, argv, o) => {
      const fixed = answered(argv);
      return fixed === null ? inner.exec(m, argv, o) : Promise.resolve(fixed);
    },
  };
  const worker = fakeWorker([(req) => startedReply({ session_id: req.attempt })]);
  const resumes: string[] = [];
  const wired: WorkerClient = {
    ...worker,
    start: async (...a) => {
      order.push("worker-start");
      return worker.start(...a);
    },
    status: async () =>
      ok({ result: "stopped", session_id: GONE, name: "n", handle: "h", cwd: "/" }),
    resume: async () => {
      order.push("resume");
      resumes.push("resume");
      return ok({ result: "resumed", session_id: GONE, name: "n", secret_hash: "a".repeat(64) });
    },
  };
  const logger = new MemoryLogger(clock);
  const deps: CliDeps = {
    clock,
    env: {},
    cwd: "/nonexistent",
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: () => {
      throw new Error("no tracker");
    },
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: () => {
      throw new Error("no results");
    },
    runner: () => {
      throw new Error("no runner");
    },
    codeHost: () => {
      throw new Error("no code host");
    },
    git: () => {
      throw new Error("no git");
    },
    readStdin: async () => "",
    transport,
    providers: () => provider,
    version,
  };
  const hqHome = tempDir();
  // The project key copy reads HQ's config file; this one lists no project, so it copies nothing.
  writeFileSync(join(hqHome, "config.json"), "{}");
  const md = machineDeps(config, { store, logger, home: hqHome, deps });
  const local = new FakeSessionRunner(async () => {
    throw new Error("no devd call is expected");
  });
  const spawn = () =>
    spawnSession(
      {
        target: { role: "engineer", card: LinearId.parse("A-9") },
        prompt: undefined,
        cwd: tempDir(),
        env: {},
        repo: "/hq/repo",
        project: "p1",
        noHq: true,
      },
      {
        store,
        runner: local,
        clock,
        logger,
        lockDir: tempDir(),
        rolesDir: tempDir(),
        machines,
        transport,
        worker: wired,
        ensure: md.ensure,
      },
    );
  const resume = () =>
    resumeSession(
      { session: GONE, message: "go", env: {} },
      {
        store,
        runner: local,
        runnerFor: (m) => runnerFor(m, wired, local),
        machines,
        clock,
        lockDir: tempDir(),
        rolesDir: tempDir(),
        ...(md.ensure === undefined ? {} : { ensure: md.ensure }),
      },
    );
  return { md, order, argvs, spawn, resume, worker, seen, store, resumes };
}

const failing: Mode[] = ["install-exit-1", "still-old", "unreachable", "install-timeout"];

describe("a spawn on a worker that devd starts", () => {
  test("the install runs on w1 before the session start", async () => {
    const r = rig("ok");
    expect((await r.spawn()).ok).toBe(true);
    expect(r.argvs).toEqual([["env", "DEVD_RELEASE_REPO=o/r", "bash", "-s", "--", HQ]]);
    expect(r.order.indexOf("bash")).toBeGreaterThan(-1);
    expect(r.order.indexOf("bash")).toBeLessThan(r.order.indexOf("worker-start"));
  });

  test("a worker that has the HQ version gets no install", async () => {
    const r = rig("current");
    expect((await r.spawn()).ok).toBe(true);
    expect(r.order).not.toContain("bash");
    expect(r.worker.starts).toHaveLength(1);
  });

  test("a worker with a newer devd gets no install and takes the session", async () => {
    const r = rig("newer");
    expect((await r.spawn()).ok).toBe(true);
    expect(r.order).not.toContain("bash");
    expect(r.worker.starts).toHaveLength(1);
  });

  test("the wanted version is deps.version, not the built one", async () => {
    const r = rig("ok", "9.9.9");
    expect((await r.spawn()).ok).toBe(true);
    expect(r.argvs).toEqual([["env", "DEVD_RELEASE_REPO=o/r", "bash", "-s", "--", "9.9.9"]]);
  });

  for (const mode of failing) {
    test(`${mode}: no session starts, w2 is not tried, and the error says so`, async () => {
      const r = rig(mode);
      const res = await r.spawn();
      expect(res.ok).toBe(false);
      expect(JSON.stringify(res)).toContain("machine w1: devd sync failed: ");
      expect(r.worker.starts).toEqual([]);
    });
  }

  test("the spawn intent outlasts a 630 s wake and is gone afterwards", async () => {
    const r = rig("ok");
    expect((await r.spawn()).ok).toBe(true);
    expect(r.seen.intents).toHaveLength(1);
    expect(r.seen.stopped).toBe(false);
    expect(r.store.activeSpawnIntents("w1")).toEqual([]);
  });

  test("the spawn intent is gone after a sync failure", async () => {
    const r = rig("install-exit-1");
    expect((await r.spawn()).ok).toBe(false);
    expect(r.seen.intents).toHaveLength(1);
    expect(r.seen.stopped).toBe(false);
    expect(r.store.activeSpawnIntents("w1")).toEqual([]);
  });
});

describe("a resume on a worker that devd starts", () => {
  test("the install runs before the resume call", async () => {
    const r = rig("ok");
    expect((await r.resume()).ok).toBe(true);
    expect(r.argvs).toEqual([["env", "DEVD_RELEASE_REPO=o/r", "bash", "-s", "--", HQ]]);
    expect(r.order.indexOf("bash")).toBeLessThan(r.order.indexOf("resume"));
  });

  test("a worker with a newer devd gets no install and the session resumes", async () => {
    const r = rig("newer");
    expect((await r.resume()).ok).toBe(true);
    expect(r.order).not.toContain("bash");
    expect(r.resumes).toHaveLength(1);
  });

  test("the wanted version is deps.version, not the built one", async () => {
    const r = rig("ok", "9.9.9");
    expect((await r.resume()).ok).toBe(true);
    expect(r.argvs).toEqual([["env", "DEVD_RELEASE_REPO=o/r", "bash", "-s", "--", "9.9.9"]]);
  });

  for (const mode of failing) {
    test(`${mode}: no resume call, and the error says so`, async () => {
      const r = rig(mode);
      const res = await r.resume();
      expect(res.ok ? "" : describeLifecycleError(res.error)).toContain("devd sync failed");
      expect(r.resumes).toEqual([]);
    });
  }

  test("the wake intent outlasts a 630 s wake and is gone afterwards", async () => {
    const r = rig("ok");
    expect((await r.resume()).ok).toBe(true);
    expect(r.seen.intents).toHaveLength(1);
    expect(r.seen.stopped).toBe(false);
    expect(r.store.activeSpawnIntents("w1")).toEqual([]);
  });

  test("the wake intent is gone after a sync failure", async () => {
    const r = rig("install-exit-1");
    expect((await r.resume()).ok).toBe(false);
    expect(r.seen.intents).toHaveLength(1);
    expect(r.seen.stopped).toBe(false);
    expect(r.store.activeSpawnIntents("w1")).toEqual([]);
  });
});
