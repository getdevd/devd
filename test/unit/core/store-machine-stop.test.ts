import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { type MachinePowerRow, Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const RUNNING: MachinePowerRow = { machine: "vm", state: "running", changed_at: 10, idle_polls: 2 };
const claim = (stopper: string) => ({
  seen: RUNNING,
  stopper,
  lease_until: 5_000,
});

function open() {
  const clock = new FakeClock(1_000);
  const res = Store.open(join(tempDir(), "d.db"), clock);
  if (!res.ok) throw new Error(res.error.kind);
  res.value.setMachinePower(RUNNING);
  return { store: res.value, clock };
}

describe("machine stop claims", () => {
  test("a stop marks the machine stopping and records the stopper", () => {
    const { store } = open();
    expect(store.beginMachineStop(claim("a"))).toBe("marked");
    expect(store.getMachinePower("vm")?.state).toBe("stopping");
    expect(store.getMachineStop("vm")).toEqual({
      machine: "vm",
      stopper: "a",
      lease_until: 5_000,
      ended_at: null,
    });
  });

  test("a record that changed since it was read is not marked", () => {
    const { store } = open();
    store.setMachinePower({ ...RUNNING, changed_at: 11 });
    expect(store.beginMachineStop(claim("a"))).toBe("changed");
    expect(store.getMachinePower("vm")?.state).toBe("running");
    expect(store.getMachineStop("vm")).toBeNull();
  });

  test("a spawn intent refuses the mark, and a stopping machine refuses the intent", () => {
    const a = open();
    expect(a.store.addSpawnIntent("s1:vm", "vm", 60_000)).toBe(true);
    expect(a.store.beginMachineStop(claim("a"))).toBe("spawn-in-flight");
    expect(a.store.getMachinePower("vm")?.state).toBe("running");
    a.store.removeSpawnIntent("s1:vm");
    expect(a.store.beginMachineStop(claim("a"))).toBe("marked");
    expect(a.store.addSpawnIntent("s2:vm", "vm", 60_000)).toBe(false);
    expect(a.store.activeSpawnIntents("vm")).toEqual([]);
  });

  test("an intent lapses after its ttl", () => {
    const { store, clock } = open();
    store.addSpawnIntent("s1:vm", "vm", 60_000);
    expect(store.activeSpawnIntents("vm")).toEqual(["s1:vm"]);
    clock.advance(60_000);
    expect(store.activeSpawnIntents("vm")).toEqual([]);
  });

  test("only the stopper that owns the claim resolves it", () => {
    const { store } = open();
    store.beginMachineStop(claim("a"));
    const next: MachinePowerRow = { ...RUNNING, state: "stopped", idle_polls: 0 };
    expect(store.resolveMachineStop("vm", "b", next)).toBe(false);
    expect(store.resolveMachineStop("vm", null, next)).toBe(false);
    expect(store.getMachinePower("vm")?.state).toBe("stopping");
    expect(store.resolveMachineStop("vm", "a", next)).toBe(true);
    expect(store.getMachinePower("vm")?.state).toBe("stopped");
    expect(store.getMachineStop("vm")).toBeNull();
    expect(store.resolveMachineStop("vm", "a", next)).toBe(false);
  });

  test("an ended mark is recorded once and only for the owner", () => {
    const { store } = open();
    store.beginMachineStop(claim("a"));
    expect(store.markMachineStopEnded("vm", "b")).toBe(false);
    expect(store.markMachineStopEnded("vm", "a")).toBe(true);
    expect(store.markMachineStopEnded("vm", "a")).toBe(false);
    expect(store.getMachineStop("vm")?.ended_at).toBe(1_000);
  });
});
