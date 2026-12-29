import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig, type ProviderConfig } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import { type MachinePowerRow, Store } from "../../../src/core/store.ts";
import { sweepMachines } from "../../../src/machines/sweep.ts";
import type { MachineProvider } from "../../../src/machines/types.ts";
import type { WorkerCallError } from "../../../src/remote/worker.ts";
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
const RESULT_OK: "ok" = "ok";
const SSH = { host: "vm.tail.net", user: "dev", key: "/keys/id" };

function rig(opts: { idleMinutes?: number; enabled?: boolean } = {}) {
  const clock = new FakeClock(START);
  const dbPath = join(tempDir(), "devd.db");
  const open = () => {
    const opened = Store.open(dbPath, clock);
    if (!opened.ok) throw new Error("store");
    return opened.value;
  };
  const store = open();
  let stops = 0;
  const prov: MachineProvider = {
    async start() {
      return ok(undefined);
    },
    async stop() {
      stops++;
      return ok(undefined);
    },
    async identity() {
      return ok({ id: "unused", probe: ["true"] });
    },
    async status() {
      return ok({ state: "running", raw: "RUNNING" });
    },
  };
  const poll = () =>
    sweepMachines({
      config: {
        machines: { vm: { slots: 1, ssh: SSH, provider } },
        sweep: {
          idle_minutes: opts.idleMinutes ?? 15,
          ...(opts.enabled === undefined ? {} : { enabled: opts.enabled }),
        },
      },
      store,
      clock,
      providers: () => prov,
      logger: new MemoryLogger(clock),
      worker: {
        async live() {
          return ok({
            result: RESULT_OK,
            sessions: [],
            foreign: [],
            load1: 0.1,
            cores: 4,
          });
        },
        async status() {
          return err<WorkerCallError>({ kind: "no-answer", detail: "no answer" });
        },
      },
      lockDir: tempDir(),
      warn: () => {},
    });
  return {
    clock,
    store,
    poll,
    stops: () => stops,
    /** A running record from `changedAt`, past the grace. */
    seed: (row: Partial<MachinePowerRow> = {}) =>
      store.setMachinePower({
        machine: "vm",
        state: "running",
        changed_at: START,
        idle_polls: 0,
        ...row,
      }),
  };
}

/** Moves the clock to `minute` after START and polls. */
async function pollAt(r: ReturnType<typeof rig>, minute: number) {
  r.clock.advance(START + minute * MIN - r.clock.now());
  await r.poll();
}

describe("sweep switch", () => {
  test("with the switch off no idle worker is stopped", async () => {
    const r = rig({ enabled: false, idleMinutes: 5 });
    r.seed({ changed_at: START - 20 * MIN });
    for (const m of [0, 5, 6, 30]) await pollAt(r, m);
    expect(r.stops()).toBe(0);
  });

  test("with the switch on a 5 minute limit stops at 5 minutes and not before", async () => {
    const r = rig({ enabled: true, idleMinutes: 5 });
    r.seed({ changed_at: START - 20 * MIN });
    await pollAt(r, 0);
    await pollAt(r, 4);
    expect(r.stops()).toBe(0);
    await pollAt(r, 5);
    expect(r.stops()).toBe(1);
  });

  test("with the switch unset an idle worker is stopped at the limit", async () => {
    const r = rig({ idleMinutes: 5 });
    r.seed({ changed_at: START - 20 * MIN });
    await pollAt(r, 0);
    await pollAt(r, 4);
    expect(r.stops()).toBe(0);
    await pollAt(r, 5);
    expect(r.stops()).toBe(1);
  });

  test("the switch is read back and unset means on", async () => {
    const dir = tempDir();
    const path = join(dir, "config.json");
    const read = (sweep: object) => {
      writeFileSync(path, JSON.stringify({ sweep }));
      return loadConfig(path);
    };
    const off = read({ idle_minutes: 5, enabled: false });
    expect(off.ok).toBe(true);
    expect(off.ok && off.value.sweep).toEqual({ idle_minutes: 5, enabled: false });
    const unset = read({});
    expect(unset.ok && unset.value.sweep?.enabled).toBeUndefined();
  });
});
