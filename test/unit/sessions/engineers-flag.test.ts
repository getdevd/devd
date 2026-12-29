import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, ProviderConfig } from "../../../src/core/config.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import { type MachinePowerRow, type NewSession, Store } from "../../../src/core/store.ts";
import { placeEngineer, placeEngineerStarting } from "../../../src/sessions/place.ts";
import { placementOf } from "../../../src/sessions/spawn.ts";
import { fakeWorker } from "../../helpers/fake-worker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ssh = { host: "h", user: "u", key: "/k" };
const repos = { p1: ["/r/1"] };
const w = (extra: Record<string, unknown> = {}) => ({ slots: 1, ssh, repos, ...extra });
const NO_SESSION_MACHINES = undefined;

function engineer(n: number, machine: string): NewSession {
  return {
    session_id: `00000000-0000-4000-8000-00000000000${n}`,
    name: `eng:A-${n}`,
    role: "engineer",
    card_id: `A-${n}`,
    project: "p1",
    machine,
    runtime: "claude",
    handle: `devd-session-${n}`,
    cwd: `/r/1/.devd/worktrees/A-${n}`,
    status: "running",
    started_at: 7_000,
  };
}

function storeWith(running: NewSession[]): Store {
  const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(5_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  for (const row of running) opened.value.insertSession(row);
  return opened.value;
}

function spawnPlace(
  machines: Config["machines"],
  running: NewSession[],
  reachable: string[],
  noHq = false,
) {
  const store = storeWith(running);
  const deps = { store, machines, worker: fakeWorker([]) };
  const res = placementOf({ project: "p1", noHq }, deps, new Set(reachable));
  return { res, rows: store.listSessions().length };
}

describe("an Engineer is placed on hq only when the config allows it", () => {
  test("hq with no engineers field is skipped for a free worker", () => {
    const { res } = spawnPlace({ hq: { slots: 4 }, w1: w() }, [], ["hq", "w1"]);
    expect(res.ok && res.value.machine).toBe("w1");
  });

  test("hq default and w1 full: refused, no row written", () => {
    const { res, rows } = spawnPlace(
      { hq: { slots: 4 }, w1: w() },
      [engineer(1, "w1")],
      ["hq", "w1"],
    );
    expect(!res.ok && res.error.code).toBe("no-free-machine");
    expect(!res.ok && res.error.detail.startsWith("no machine has a free slot")).toBe(true);
    expect(rows).toBe(1);
  });

  test("hq.engineers true takes the Engineer; --no-hq refuses it", () => {
    const machines = { hq: { slots: 1, engineers: true }, w1: w() };
    const running = [engineer(1, "w1")];
    const on = spawnPlace(machines, running, ["hq", "w1"]);
    expect(on.res.ok && on.res.value.machine).toBe("hq");
    const off = spawnPlace(machines, running, ["hq", "w1"], true);
    expect(!off.res.ok && off.res.error.code).toBe("no-free-machine");
  });

  test("a worker with engineers false is never picked", () => {
    const { res } = spawnPlace({ hq: { slots: 4 }, w1: w({ engineers: false }) }, [], ["hq", "w1"]);
    expect(!res.ok && res.error.code).toBe("no-free-machine");
  });

  test("a config with no machines places on hq up to the limit", () => {
    const base = { machines: NO_SESSION_MACHINES, project: "p1", reachable: new Set<string>() };
    const store = storeWith([1, 2, 3, 4].map((n) => engineer(n, "hq")));
    const rows = (n: number) => store.runningSessions().slice(0, n);
    expect(placeEngineer({ ...base, running: rows(3) })).toEqual(
      ok({ machine: "hq", repoPath: null }),
    );
    expect(placeEngineer({ ...base, running: rows(4) }).ok).toBe(false);
  });
});

describe("placeEngineerStarting skips machines that take no Engineers", () => {
  const prov: ProviderConfig = {
    kind: "gce",
    project: "x",
    zone: "z",
    instance: "i",
    account: "a",
  };
  const stopped = (alias: string): MachinePowerRow => ({
    machine: alias,
    state: "stopped",
    changed_at: 0,
    idle_polls: 0,
  });
  const run = async (machines: NonNullable<Config["machines"]>) => {
    const calls: string[] = [];
    const res = await placeEngineerStarting({
      machines,
      project: "p1",
      running: [],
      reachable: new Set(),
      power: stopped,
      ensure: async (alias): Promise<Result<void, string>> => {
        calls.push(alias);
        return ok(undefined);
      },
    });
    return { calls, res };
  };
  const hq = { slots: 1, provider: prov };
  const w2 = w({ provider: prov, engineers: false });
  const w3 = w({ provider: prov });

  test("only w3 is started and takes the Engineer", async () => {
    const r = await run({ hq, w2, w3 });
    expect(r.calls).toEqual(["w3"]);
    expect(r.res).toEqual(ok({ machine: "w3", repoPath: "/r/1" }));
  });

  test("without w3 nothing is started and the spawn is refused", async () => {
    const r = await run({ hq, w2 });
    expect(r.calls).toEqual([]);
    expect(!r.res.ok && r.res.error.startsWith("no machine has a free slot")).toBe(true);
  });
});
