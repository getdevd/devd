import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { ProviderConfig } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { sweepMachines } from "../../../src/machines/sweep.ts";
import type { MachineProvider } from "../../../src/machines/types.ts";
import type { WorkerCallError } from "../../../src/remote/worker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const provider: ProviderConfig = {
  kind: "gce",
  project: "p",
  zone: "z",
  instance: "vm1",
  account: "a@b.c",
};

async function run() {
  const clock = new FakeClock(100 * MIN);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const row = (machine: string) =>
    store.setMachinePower({
      machine,
      state: "running",
      changed_at: 0,
      idle_polls: 0,
      idle_since: null,
    });
  row("gone");
  row("kept");
  let stops = 0;
  const calls: string[] = [];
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
      calls.push("status");
      return ok({ state: "running", raw: "RUNNING" });
    },
  };
  const warnings: string[] = [];
  await sweepMachines({
    config: {
      machines: { kept: { slots: 1, ssh: { host: "h", user: "u", key: "/k" }, provider } },
      sweep: { idle_minutes: 15 },
    },
    store,
    clock,
    providers: () => prov,
    logger: new MemoryLogger(clock),
    worker: {
      async live() {
        return ok({ result: "ok", sessions: [], foreign: [], load1: 0, cores: 4 });
      },
      async status() {
        return err<WorkerCallError>({ kind: "no-answer", detail: "no answer" });
      },
    },
    lockDir: tempDir(),
    warn: (l) => warnings.push(l),
  });
  return { store, stops, warnings };
}

describe("a machine that left the config", () => {
  test("its power record is cleared and its VM is not stopped", async () => {
    const r = await run();
    expect(r.store.getMachinePower("gone")).toBeNull();
    expect(r.store.getMachinePower("kept")).not.toBeNull();
    expect(r.stops).toBe(0);
  });

  test("one line names the VM that may still run", async () => {
    const r = await run();
    const lines = r.warnings.filter((l) => l.includes("gone"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("may still run");
  });
});
