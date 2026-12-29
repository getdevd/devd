import { expect, test } from "bun:test";
import type { GateEvent } from "../../../src/metrics/report.ts";

const ev = (data: Record<string, unknown>): GateEvent => ({ kind: "verify.attempt", data });

async function load() {
  const mod = await import("../../../src/metrics/report.ts").catch(() => null);
  expect(typeof mod?.machineLines).toBe("function");
  return mod?.machineLines;
}

test("an event from before the machine fields reads without error and is left out", async () => {
  const machineLines = await load();
  const old = ev({ card: "A-1", outcome: "passed", duration_ms: 1000 });
  expect(machineLines?.([old])).toEqual([]);
});

test("verify duration and loads are grouped by machine", async () => {
  const machineLines = await load();
  const lines = machineLines?.([
    ev({
      card: "A-1",
      duration_ms: 2000,
      machine: "m1",
      machine_type: "c4d",
      cpus: 8,
      load_start: 1,
      load_peak: 3,
    }),
    ev({ card: "A-2", duration_ms: 4000, machine: "m1", cpus: 8, load_start: 2, load_peak: 5 }),
    ev({ card: "A-3", duration_ms: 1000, machine: "m2", cpus: 4, load_start: 0.5, load_peak: 0.5 }),
    ev({ card: "A-4", duration_ms: 1000 }),
  ]);
  expect(lines).toEqual([
    {
      machine: "m1",
      machine_type: "c4d",
      cpus: 8,
      attempts: 2,
      duration_ms: 6000,
      mean_load_start: 1.5,
      max_load_peak: 5,
    },
    {
      machine: "m2",
      machine_type: null,
      cpus: 4,
      attempts: 1,
      duration_ms: 1000,
      mean_load_start: 0.5,
      max_load_peak: 0.5,
    },
  ]);
});
