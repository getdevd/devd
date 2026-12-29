import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { ProviderConfig } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { countedProviders } from "../../../src/machines/counted-providers.ts";
import type { OutsideReading } from "../../../src/machines/outside-use.ts";
import { sweepMachines } from "../../../src/machines/sweep.ts";
import type { MachineProvider, ProviderFactory } from "../../../src/machines/types.ts";
import { PassReads } from "../../../src/remote/pass-reads.ts";
import type { WorkerCallError, WorkerClient } from "../../../src/remote/worker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const START = 100 * MIN;
const timeoutMs = 30_000;
const provider: ProviderConfig = {
  kind: "gce",
  project: "p",
  zone: "z",
  instance: "vm1",
  account: "a@b.c",
};
const SSH = { host: "vm.tail.net", user: "dev", key: "/keys/id" };
const CLEAN: OutsideReading = { load1: 0.1, tmux_sessions: 0, users: [], agents: [], builds: [] };
const SESSION = "11111111-1111-4111-8111-111111111111";

type Rig = {
  /** What the second live call (after the stop claim) lists. */
  readonly afterClaim: string[];
  readonly outside: OutsideReading;
  readonly stopResult?: "fails";
  readonly status?: "running" | "stopped";
};

/** Two sweeps, at idle minute 0 and 15; the second is one pass with a snapshot and its reads. */
async function pass(rig: Rig) {
  const clock = new FakeClock(START);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const log: string[] = [];
  let lives = 0;
  const single = (verb: string) => async () => {
    log.push(`single ${verb}`);
    return err<WorkerCallError>({ kind: "no-answer", detail: "no answer" });
  };
  const client: WorkerClient = {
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
    live: async (): ReturnType<WorkerClient["live"]> => {
      lives++;
      log.push(`live ${lives}`);
      const sessions =
        lives >= 2 ? rig.afterClaim.map((id) => ({ session_id: id, name: "n" })) : [];
      return ok({ result: "ok", sessions, foreign: [], load1: 0.1, cores: 4 });
    },
  };
  let stops = 0;
  const machine: MachineProvider = {
    async start() {
      return ok(undefined);
    },
    async stop() {
      stops++;
      log.push("provider stop");
      return rig.stopResult === "fails"
        ? err({ kind: "spawn-failed", detail: "gcloud failed" })
        : ok(undefined);
    },
    async identity() {
      return ok({ id: "unused", probe: ["true"] });
    },
    async status() {
      log.push("provider status");
      return ok({ state: rig.status ?? "running", raw: "RUNNING" });
    },
  };
  const make: ProviderFactory = () => machine;
  store.setMachinePower({
    machine: "vm",
    state: "running",
    changed_at: START - 20 * MIN,
    idle_polls: 0,
  });
  const warnings: string[] = [];
  // Each sweep is one pass, with its own reads.
  const newReads = () =>
    new PassReads({
      fetch: async (machine): ReturnType<NonNullable<WorkerClient["snapshot"]>> => {
        log.push(`snapshot ${machine}`);
        return ok({
          result: "ok",
          lines: 200,
          sessions: [],
          foreign: [],
          load1: 0.1,
          cores: 4,
          disk: null,
          verify_checked: [],
          verify_live: [],
        });
      },
      timeoutMs,
    });
  let reads = newReads();
  for (const minute of [0, 15]) {
    reads = newReads();
    const providers = countedProviders(
      make,
      () => reads.count("kept"),
      () => reads.count("other"),
    );
    clock.advance(START + minute * MIN - clock.now());
    log.length = 0;
    lives = 0;
    await sweepMachines({
      config: {
        machines: { vm: { slots: 1, ssh: SSH, provider } },
        sweep: { idle_minutes: 15 },
      },
      store,
      clock,
      providers,
      logger: new MemoryLogger(clock),
      worker: reads.wrap(client),
      outside: {
        read: async () => {
          log.push("outside read");
          return ok(rig.outside);
        },
      },
      lockDir: tempDir(),
      warn: (l) => warnings.push(l),
    });
  }
  return {
    log,
    stops,
    warnings,
    reads,
    power: store.getMachinePower("vm"),
    events: store.listEvents(),
  };
}

describe("the reads the sweep keeps at their point", () => {
  test("a session found by the idle check after the claim sends the machine back to running", async () => {
    const r = await pass({ afterClaim: [SESSION], outside: CLEAN });
    // The first idle check and the check after the claim are two live commands.
    expect(r.log.filter((l) => l.startsWith("live"))).toEqual(["live 1", "live 2"]);
    expect(r.stops).toBe(0);
    expect(r.log).not.toContain("provider stop");
    expect(r.power?.state).toBe("running");
    expect(r.reads.counts().kept).toBeGreaterThanOrEqual(1);
  });

  test("the outside read comes after the idle check after the claim, and a sign cancels the stop", async () => {
    const r = await pass({ afterClaim: [], outside: { ...CLEAN, users: ["bob"] } });
    const lives = r.log.map((l, i) => (l.startsWith("live") ? i : -1)).filter((i) => i >= 0);
    expect(lives).toHaveLength(2);
    const outsideAt = r.log.indexOf("outside read");
    expect(outsideAt).toBeGreaterThan(lives[1] ?? Number.POSITIVE_INFINITY);
    expect(r.stops).toBe(0);
    const cancelled = r.events.filter((e) => e.kind === "machine.stop-cancelled");
    expect(cancelled).toHaveLength(1);
    expect(JSON.stringify(cancelled[0]?.data)).toContain("bob");
    expect(JSON.stringify(cancelled[0]?.data)).not.toContain("read_error");
    expect(r.power?.state).toBe("running");
  });

  test("a failed stop is followed by one provider status call, and the record follows it", async () => {
    const r = await pass({
      afterClaim: [],
      outside: CLEAN,
      stopResult: "fails",
      status: "running",
    });
    const at = r.log.indexOf("provider stop");
    expect(at).toBeGreaterThanOrEqual(0);
    expect(r.log.slice(at)).toEqual(["provider stop", "provider status"]);
    expect(r.power?.state).toBe("running");
    const counts = r.reads.counts();
    expect(counts.kept).toBeGreaterThanOrEqual(2);
  });
});
