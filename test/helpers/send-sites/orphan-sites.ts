/** The send sites of the cloud VM check: an idle machine, an unlisted VM, a stop and a failed stop. */
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { orphanVms } from "../../../src/tick/orphan-vms.ts";
import type { Row, Site } from "./kit.ts";
import { NOW } from "./kit.ts";
import { fileStore, ranOn, tickCtx } from "./tick-kit.ts";

const HOUR = 3_600_000;
const URL = "https://www.googleapis.com/compute/v1/projects/x";

const row = (kind: string): Row[] => [{ kind, to: "em", state: "pending" }];

/** One configured GCE machine `box`; the project lists the VMs `labels` and stops with `stopExit`. */
function cloudRun(opts: { labels?: object; stopExit?: number; idleHours?: number }) {
  const clock = new FakeClock(NOW);
  const store = fileStore(clock);
  const config: Config = {
    sweep: { idle_wake_hours: 6 },
    machines: {
      box: {
        slots: 1,
        provider: {
          kind: "gce",
          project: "proj-a",
          zone: "us-a",
          instance: "vm-box",
          account: "a@x",
        },
      },
    },
  };
  if (opts.idleHours !== undefined)
    store.setMachinePower({
      machine: "box",
      state: "running",
      changed_at: NOW - 20 * HOUR,
      idle_polls: 0,
      idle_since: NOW - opts.idleHours * HOUR,
    });
  const vms =
    opts.labels === undefined
      ? []
      : [
          {
            name: "stray",
            status: "RUNNING",
            zone: `${URL}/zones/eu-w1`,
            machineType: `${URL}/zones/eu-w1/machineTypes/n2-big`,
            labels: opts.labels,
          },
        ];
  const ctx = tickCtx(store, clock, {
    config,
    logger: new MemoryLogger(clock),
    exec: async (req) => {
      const listing = req.args?.includes("list") === true;
      const exitCode = listing ? 0 : (opts.stopExit ?? 0);
      return ok({
        exitCode,
        stdout: listing ? JSON.stringify(vms) : "",
        stderr: exitCode === 0 ? "" : "denied",
        timedOut: false,
        pid: 1,
        signal: null,
        truncated: false,
        durationMs: 1,
      });
    },
  });
  return ranOn(store, () => orphanVms(ctx, "p"));
}

export const ORPHAN_SITES: Site[] = [
  {
    id: "tick/orphan-vms.ts:idleMachines:machine-idle",
    rows: row("machine-idle"),
    run: () => cloudRun({ idleHours: 7 }),
  },
  {
    id: "tick/orphan-vms.ts:listTarget:cloud-vm-unlisted",
    rows: row("cloud-vm-unlisted"),
    run: () => cloudRun({ labels: {} }),
  },
  {
    id: "tick/orphan-vms.ts:stopVm:cloud-vm-stopped",
    rows: row("cloud-vm-stopped"),
    run: () => cloudRun({ labels: { "devd-safe-to-stop": "true" } }),
  },
  {
    id: "tick/orphan-vms.ts:stopVm:cloud-vm-stop-failed",
    rows: row("cloud-vm-stop-failed"),
    run: () => cloudRun({ labels: { "devd-safe-to-stop": "true" }, stopExit: 1 }),
  },
];
