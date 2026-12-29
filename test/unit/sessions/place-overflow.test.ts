/** Placement by load and by the `overflow` tier. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, ProviderConfig } from "../../../src/core/config.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import {
  type MachinePowerRow,
  type NewSession,
  type SessionRow,
  Store,
} from "../../../src/core/store.ts";
import {
  type MachineLoad,
  placeEngineer,
  placeEngineerStarting,
} from "../../../src/sessions/place.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ssh = { host: "h", user: "u", key: "/k" };
const prov: ProviderConfig = { kind: "gce", project: "x", zone: "z", instance: "i", account: "a" };
const m = (extra: Record<string, unknown> = {}) => ({
  slots: 3,
  ssh,
  repos: { p1: ["/r/1"] },
  ...extra,
});

let counter = 0;
function engineers(machine: string, n: number): NewSession[] {
  return Array.from({ length: n }, (_, i) => ({
    session_id: `00000000-0000-4000-8000-${String(++counter).padStart(12, "0")}`,
    name: `eng:${machine}-${i}`,
    role: "engineer",
    card_id: `A-${machine}${i}`,
    project: "p1",
    machine,
    runtime: "claude",
    handle: `h-${machine}${i}`,
    cwd: `/r/1/.devd/worktrees/${machine}${i}`,
    status: "running",
    started_at: 100 + i,
  }));
}
const rows = (...sets: NewSession[][]): SessionRow[] => {
  const opened = Store.open(join(tempDir(), "d.db"), new FakeClock(1));
  if (!opened.ok) throw new Error(opened.error.kind);
  for (const row of sets.flat()) opened.value.insertSession(row);
  return opened.value.runningSessions();
};
const load = (load1: number, cores = 8): MachineLoad => ({ load1, cores });

describe("overflow and load in placeEngineer", () => {
  const machines = (): NonNullable<Config["machines"]> => ({
    w1: m(),
    w2: m({ overflow: true }),
  });

  test("an overflow machine is not used while a regular machine can take the Engineer", () => {
    const placed = placeEngineer({
      machines: machines(),
      project: "p1",
      running: rows(engineers("w1", 2)),
      reachable: new Set(["w1", "w2"]),
      loads: new Map([["w1", load(1)]]),
    });
    expect(placed.ok && placed.value.machine).toBe("w1");
  });

  test("an overflow machine is used when the regular machine is full or loaded", () => {
    const base = { machines: machines(), project: "p1", reachable: new Set(["w1", "w2"]) };
    const full = placeEngineer({ ...base, running: rows(engineers("w1", 3)) });
    expect(full.ok && full.value.machine).toBe("w2");
    const loaded = placeEngineer({
      ...base,
      running: rows(engineers("w1", 1)),
      loads: new Map([["w1", load(9)]]),
    });
    expect(loaded.ok && loaded.value.machine).toBe("w2");
    expect(loaded.ok && loaded.value.skippedForLoad).toEqual([
      { machine: "w1", load1: 9, cores: 8 },
    ]);
    const both = placeEngineer({
      ...base,
      running: rows(engineers("w1", 1)),
      loads: new Map([
        ["w1", load(9)],
        ["w2", load(9)],
      ]),
    });
    expect(both.ok).toBe(false);
    expect(!both.ok && both.error).toContain("w1: load 9 above 8 cores");
  });

  test("a load equal to the core count is not loaded", () => {
    const placed = placeEngineer({
      machines: machines(),
      project: "p1",
      running: rows(),
      reachable: new Set(["w1"]),
      loads: new Map([["w1", load(8)]]),
    });
    expect(placed.ok && placed.value.machine).toBe("w1");
  });

  test("a loaded home machine gets no Engineer", () => {
    const placed = placeEngineer({
      machines: { w1: m(), w3: m() },
      project: "p1",
      running: rows(),
      reachable: new Set(["w1", "w3"]),
      home: new Set(["w1"]),
      loads: new Map([["w1", load(12)]]),
    });
    expect(placed.ok && placed.value.machine).toBe("w3");
  });
});

describe("placeEngineerStarting follows the tier order", () => {
  const power = (alias: string): MachinePowerRow => ({
    machine: alias,
    state: "stopped",
    changed_at: 0,
    idle_polls: 0,
  });
  const run = async (machines: NonNullable<Config["machines"]>, reachable: string[]) => {
    const calls: string[] = [];
    const res = await placeEngineerStarting({
      machines,
      project: "p1",
      running: rows(engineers("w1", 3)),
      reachable: new Set(reachable),
      power: (alias) => (reachable.includes(alias) ? null : power(alias)),
      ensure: async (alias): Promise<Result<void, string>> => {
        calls.push(alias);
        return ok(undefined);
      },
    });
    return { calls, machine: res.ok ? res.value.machine : res.error };
  };

  test("a stopped regular machine starts before a running overflow one is used", async () => {
    const out = await run({ w1: m(), w2: m({ provider: prov }), w3: m({ overflow: true }) }, [
      "w1",
      "w3",
    ]);
    expect(out).toEqual({ calls: ["w2"], machine: "w2" });
  });

  test("a stopped overflow machine starts when nothing else has room", async () => {
    const out = await run({ w1: m(), w3: m({ overflow: true, provider: prov }) }, ["w1"]);
    expect(out).toEqual({ calls: ["w3"], machine: "w3" });
  });

  test("a regular machine that fails to start does not stop an overflow machine from being used", async () => {
    const calls: string[] = [];
    const res = await placeEngineerStarting({
      machines: { w1: m(), w2: m({ provider: prov }), w3: m({ overflow: true }) },
      project: "p1",
      running: rows(engineers("w1", 3)),
      reachable: new Set(["w1", "w3"]),
      power: (alias) => (alias === "w2" ? power(alias) : null),
      ensure: async (alias): Promise<Result<void, string>> => {
        calls.push(alias);
        return err("boom");
      },
    });
    expect(calls).toEqual(["w2"]);
    expect(res.ok && res.value.machine).toBe("w3");
  });

  test("the start error is returned when no other machine can take the Engineer", async () => {
    const res = await placeEngineerStarting({
      machines: { w1: m(), w2: m({ provider: prov }) },
      project: "p1",
      running: rows(engineers("w1", 3)),
      reachable: new Set(["w1"]),
      power: (alias) => (alias === "w2" ? power(alias) : null),
      ensure: async (): Promise<Result<void, string>> => err("boom"),
    });
    expect(!res.ok && res.error).toBe("could not start w2: boom");
  });

  test("a machine skipped for load is kept when a started machine takes the Engineer", async () => {
    const res = await placeEngineerStarting({
      machines: { w1: m(), w2: m({ provider: prov }) },
      project: "p1",
      running: rows(engineers("w1", 1)),
      reachable: new Set(["w1"]),
      loads: new Map([["w1", load(9)]]),
      power: (alias) => (alias === "w2" ? power(alias) : null),
      ensure: async (): Promise<Result<void, string>> => ok(undefined),
    });
    expect(res.ok && res.value.machine).toBe("w2");
    expect(res.ok && res.value.skippedForLoad).toEqual([{ machine: "w1", load1: 9, cores: 8 }]);
  });

  test("the other stopped regular machines are tried before overflow when a start fails", async () => {
    const calls: string[] = [];
    const res = await placeEngineerStarting({
      machines: {
        w1: m(),
        w2: m({ provider: prov }),
        w4: m({ provider: prov }),
        w3: m({ overflow: true }),
      },
      project: "p1",
      running: rows(engineers("w1", 3)),
      reachable: new Set(["w1", "w3"]),
      power: (alias) => (alias === "w2" || alias === "w4" ? power(alias) : null),
      ensure: async (alias): Promise<Result<void, string>> => {
        calls.push(alias);
        return alias === "w2" ? err("boom") : ok(undefined);
      },
    });
    expect(calls).toEqual(["w2", "w4"]);
    expect(res.ok && res.value.machine).toBe("w4");
  });
});
