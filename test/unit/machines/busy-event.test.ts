import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import type { ProviderConfig } from "../../../src/core/config.ts";
import { JsonlFileLogger, MemoryLogger, resetLogWriteWarning } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { SweepDeps } from "../../../src/machines/sweep.ts";
import type { MachineProvider } from "../../../src/machines/types.ts";
import type { WorkerCallError, WorkerClient } from "../../../src/remote/worker.ts";
import { tempDir } from "../../helpers/tmp.ts";

type Live = Awaited<ReturnType<WorkerClient["live"]>>;
const SSH = { host: "vm.tail.net", user: "dev", key: "/keys/id" };
const gce = (instance: string): ProviderConfig => ({
  kind: "gce",
  project: "p",
  zone: "z",
  instance,
  account: "a@b.c",
});
const live = (o: Partial<{ sessions: string[]; foreign: number; load1: number }> = {}): Live =>
  ok({
    result: "ok",
    sessions: (o.sessions ?? []).map((s) => ({ session_id: s, name: "eng:X" })),
    foreign: Array.from({ length: o.foreign ?? 0 }, (_, i) => ({
      pid: i,
      command: "claude --api-key sk-secret-secret-secret-123 /home/u/file",
    })),
    load1: o.load1 ?? 0.1,
    cores: 4,
  });

function rig(aliases: string[], lives: Record<string, Live>, answers = false) {
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const machines: Record<string, { slots: number; ssh: typeof SSH; provider: ProviderConfig }> = {};
  for (const a of aliases) {
    machines[a] = { slots: 1, ssh: SSH, provider: gce(a) };
    store.setMachinePower({
      machine: a,
      state: "running",
      changed_at: 0,
      idle_polls: 0,
      idle_since: null,
    });
  }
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
      return ok({ state: "running", raw: "RUNNING" });
    },
  };
  const deps: { -readonly [K in keyof SweepDeps]: SweepDeps[K] } = {
    config: { machines, sweep: { idle_minutes: 1000 } },
    store,
    clock,
    providers: () => provider,
    logger: new MemoryLogger(clock),
    worker: {
      async live(alias) {
        return lives[alias] ?? live();
      },
      async status(_alias, id) {
        if (answers)
          return ok({ result: "running", session_id: id, name: "eng:X", handle: "h", cwd: "/r" });
        return err<WorkerCallError>({ kind: "no-answer", detail: "no answer" });
      },
    },
    lockDir: tempDir(),
    warn: () => {},
  };
  const poll = async () => {
    const mod = await import("../../../src/machines/sweep.ts").catch(() => null);
    expect(mod?.sweepMachines).toBeDefined();
    await mod?.sweepMachines(deps);
  };
  const logger = new MemoryLogger(clock);
  deps.logger = logger;
  /** The `machine_busy` records, each as its fields but `kind` and `at`; no `machine.busy` event may exist. */
  const busy = () => {
    expect(store.listEvents().filter((e) => e.kind === "machine.busy")).toEqual([]);
    return logger.lines
      .filter((l) => l.kind === "machine_busy")
      .map(({ kind: _k, at: _a, ...data }) => ({ data }));
  };
  return { store, poll, busy, deps, clock };
}

const Data = z.object({
  machine: z.string(),
  worker_sessions: z.array(z.string()),
  worker_error: z.string().nullable(),
});
const FIELDS = [
  "foreign",
  "hq_rows",
  "load_busy",
  "machine",
  "spawns_in_flight",
  "stale_rows",
  "worker_error",
  "worker_sessions",
];
const SID = "00000000-0000-4000-8000-000000000001";
const none = {
  machine: "vm",
  hq_rows: [],
  worker_sessions: [],
  stale_rows: [],
  spawns_in_flight: [],
  foreign: 0,
  worker_error: null,
  load_busy: null,
};

describe("machine_busy log record", () => {
  test("a worker session alone writes one record", async () => {
    const r = rig(["vm"], { vm: live({ sessions: ["s1"] }) });
    await r.poll();
    expect(r.busy()).toHaveLength(1);
    expect(r.busy()[0]?.data).toEqual({ ...none, worker_sessions: ["s1"] });
  });

  test.each([
    ["an HQ row", true, { hq_rows: [SID] }],
    ["a stale row", false, { stale_rows: [SID] }],
  ])("%s alone", async (_n, answers, want) => {
    const r = rig(["vm"], {}, answers);
    r.store.insertSession({
      session_id: SID,
      name: "eng:X",
      role: "engineer",
      card_id: "X-1",
      project: "p",
      machine: "vm",
      runtime: "remote",
      handle: "h",
      cwd: "/r",
      status: "running",
      started_at: 1,
    });
    await r.poll();
    expect(r.busy()).toHaveLength(1);
    expect(r.busy()[0]?.data).toEqual({ ...none, ...want });
  });

  test("a foreign process is a count", async () => {
    const r = rig(["vm"], { vm: live({ foreign: 2 }) });
    await r.poll();
    expect(r.busy()[0]?.data).toEqual({ ...none, foreign: 2 });
  });

  test("load alone", async () => {
    const r = rig(["vm"], { vm: live({ load1: 3 }) });
    await r.poll();
    expect(r.busy()[0]?.data).toEqual({ ...none, load_busy: { load1: 3, cores: 4 } });
  });

  test("a spawn in flight alone", async () => {
    const r = rig(["vm"], {});
    r.store.addSpawnIntent("intent-1", "vm", 60_000);
    await r.poll();
    expect(r.busy()).toHaveLength(1);
    expect(r.busy()[0]?.data).toEqual({ ...none, spawns_in_flight: ["intent-1"] });
  });

  test("a worker error alone", async () => {
    const r = rig(["vm"], { vm: err<WorkerCallError>({ kind: "no-answer", detail: "no answer" }) });
    await r.poll();
    expect(r.busy()[0]?.data).toEqual({ ...none, worker_error: "no-answer: no answer" });
  });

  test("a busy and an idle machine: one record, for the busy one, and no event", async () => {
    const r = rig(["vm", "idle"], { vm: live({ sessions: ["s1"] }) });
    await r.poll();
    expect(r.busy()).toEqual([{ data: { ...none, worker_sessions: ["s1"] } }]);
    expect(r.store.listEvents().some((e) => e.kind === "machine.busy")).toBe(false);
  });

  test("an idle poll writes nothing", async () => {
    const r = rig(["vm"], {});
    await r.poll();
    expect(r.busy()).toHaveLength(0);
  });

  test("several causes write one record with all of them", async () => {
    const r = rig(["vm"], { vm: live({ sessions: ["s1"], foreign: 1, load1: 3 }) });
    await r.poll();
    expect(r.busy()).toHaveLength(1);
    expect(r.busy()[0]?.data).toEqual({
      ...none,
      worker_sessions: ["s1"],
      foreign: 1,
      load_busy: { load1: 3, cores: 4 },
    });
  });

  test("two busy VMs write two records", async () => {
    const r = rig(["vm", "vm2"], {
      vm: live({ sessions: ["a"] }),
      vm2: live({ sessions: ["b"] }),
    });
    await r.poll();
    expect(r.busy().map((e) => Data.parse(e.data).machine)).toEqual(["vm", "vm2"]);
  });

  test("two busy polls write two records", async () => {
    const r = rig(["vm"], { vm: live({ sessions: ["a"] }) });
    await r.poll();
    // A busy look pauses the next look for 5 minutes.
    r.clock.advance(5 * 60_000);
    await r.poll();
    expect(r.busy()).toHaveLength(2);
  });

  test("a long list is cut to 20 and only the listed fields are present", async () => {
    const ids = Array.from({ length: 30 }, (_, i) => `s${i}`);
    const r = rig(["vm"], { vm: live({ sessions: ids, foreign: 1 }) });
    await r.poll();
    expect(r.busy()).toHaveLength(1);
    const data = Data.parse(r.busy()[0]?.data);
    expect(Object.keys(r.busy()[0]?.data ?? {}).sort()).toEqual(FIELDS);
    expect(data.worker_sessions).toEqual(ids.slice(0, 20));
    expect(JSON.stringify(r.busy()[0]?.data)).not.toContain("sk-secret");
    expect(JSON.stringify(r.busy()[0]?.data)).not.toContain("/home/u");
  });

  test("a worker error is cut to 200 characters", async () => {
    const detail = "failed ".repeat(60);
    const r = rig(["vm"], { vm: err<WorkerCallError>({ kind: "no-answer", detail }) });
    await r.poll();
    expect(r.busy()).toHaveLength(1);
    const e = Data.parse(r.busy()[0]?.data).worker_error ?? "";
    expect(e.length).toBe(200);
  });

  test("a worker error loses its path, token, command line and file content", async () => {
    const detail =
      "ssh failed at /home/u/.ssh/id_rsa token=ghp_abcdefghijklmnopqrstuvwxyz0123 " +
      "ran 'ssh -i key host rm -rf x' command: bash -c secret\nfile content: PRIVATE KEY";
    const r = rig(["vm"], { vm: err<WorkerCallError>({ kind: "no-answer", detail }) });
    await r.poll();
    expect(r.busy()).toHaveLength(1);
    const raw = JSON.stringify(r.busy()[0]?.data);
    for (const bad of ["/home/u", "id_rsa", "ghp_", "ssh -i", "bash -c", "secret", "PRIVATE", "rm"])
      expect(raw).not.toContain(bad);
    expect(Data.parse(r.busy()[0]?.data).worker_error).toStartWith("no-answer: ssh failed");
  });

  test("a thrown error with a token in its name logs the class Error", async () => {
    const r = rig(["vm"], {});
    const bad = new Error("boom");
    bad.name = "ghp_abcdefghijklmnopqrstuvwxyz0123";
    const worker = r.deps.worker;
    worker.live = async () => {
      throw bad;
    };
    await r.poll();
    expect(r.busy()).toHaveLength(1);
    const raw = JSON.stringify(r.busy()[0]?.data);
    expect(raw).not.toContain("ghp_");
    expect(Data.parse(r.busy()[0]?.data).worker_error).toStartWith("Error: ");
  });
});

test("an unwritable log: a sweep with a busy machine counts it busy as usual and warns once", async () => {
  const blocker = join(tempDir(), "a-file");
  writeFileSync(blocker, "not a directory");
  const r = rig(["vm"], { vm: live({ sessions: ["s1"] }) });
  r.store.setMachinePower({
    machine: "vm",
    state: "running",
    changed_at: 0,
    idle_polls: 3,
    idle_since: 500_000,
  });
  r.deps.logger = new JsonlFileLogger(join(blocker, "devd.log"), new FakeClock(0), {
    warnOnce: true,
  });
  const warned: string[] = [];
  resetLogWriteWarning((text) => warned.push(text));
  try {
    await r.poll();
    await r.poll();
  } finally {
    resetLogWriteWarning();
  }
  expect(r.store.getMachinePower("vm")).toMatchObject({ idle_polls: 0, idle_since: null });
  expect(r.store.listEvents().some((e) => e.kind === "machine.busy")).toBe(false);
  expect(warned).toHaveLength(1);
  expect(warned[0]).toContain("could not write the log");
});
