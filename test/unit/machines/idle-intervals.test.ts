import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { ProviderConfig } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import { MIGRATIONS, Store } from "../../../src/core/store.ts";
import { sweepMachines } from "../../../src/machines/sweep.ts";
import type { MachineProvider } from "../../../src/machines/types.ts";
import type { WorkerCallError } from "../../../src/remote/worker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = 1_000 * HOUR;
const at = (minute: number) => T0 + minute * MIN;
const day = (alias: string, s: Store) => s.idleMinutes(alias, s_now(s) - 24 * HOUR, s_now(s));
let nowMs = T0;
const s_now = (_s: Store) => nowMs;

const RESULT_OK: "ok" = "ok";
const SSH = { host: "vm.tail.net", user: "dev", key: "/keys/id" };
const provider = (instance: string, project: string): ProviderConfig => ({
  kind: "gce",
  project,
  zone: "z",
  instance,
  account: "a@b.c",
});

function open(path: string, clock: FakeClock): Store {
  const r = Store.open(path, clock);
  if (!r.ok) throw new Error("store");
  expect(typeof r.value.addIdleInterval).toBe("function");
  expect(typeof r.value.idleMinutes).toBe("function");
  return r.value;
}

function rig(state: "RUNNING" | "TERMINATED" = "RUNNING") {
  const clock = new FakeClock(T0);
  const path = join(tempDir(), "devd.db");
  const store = open(path, clock);
  let busy = false;
  let calls = 0;
  const prov: MachineProvider = {
    async start() {
      calls++;
      return ok(undefined);
    },
    async stop() {
      calls++;
      return ok(undefined);
    },
    async identity() {
      return ok({ id: "unused", probe: ["true"] });
    },
    async status() {
      return ok({ state: state === "RUNNING" ? "running" : "stopped", raw: state });
    },
  };
  const poll = async (minute: number) => {
    clock.advance(at(minute) - clock.now());
    nowMs = clock.now();
    await sweepMachines({
      config: {
        machines: {
          a: { slots: 1, ssh: SSH, provider: provider("a", "p1") },
          b: { slots: 1, ssh: SSH, provider: provider("b", "p2") },
        },
        sweep: { idle_minutes: 24 * 60 },
      },
      store,
      clock,
      providers: () => prov,
      logger: new MemoryLogger(clock),
      worker: {
        async live() {
          return ok({
            result: RESULT_OK,
            sessions: busy ? [{ session_id: "s1", name: "eng:MOX-1" }] : [],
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
  };
  const seed = (machine: string, idle_since: number | null, changed = at(-60)) =>
    store.setMachinePower({
      machine,
      state: "running",
      changed_at: changed,
      idle_polls: 0,
      idle_since,
    });
  return {
    clock,
    path,
    store,
    poll,
    seed,
    calls: () => calls,
    setBusy: (b: boolean) => {
      busy = b;
    },
  };
}

/**
 * The sorted module names a source file imports at run time, read by the Bun parser: every
 * static form, a multiline list, a bare import and a dynamic `import()`. A type-only import
 * is erased and loads no module.
 */
function importsOf(file: string): string[] {
  const found = new Bun.Transpiler({ loader: "ts" }).scanImports(readFileSync(file, "utf8"));
  return [...new Set(found.map((i) => i.path))].sort();
}

const rows = (path: string, alias = "a") => {
  const db = new Database(path, { readonly: true });
  const table = db.query("SELECT name FROM sqlite_master WHERE name = 'machine_idle_intervals'");
  expect(table.get()).not.toBeNull();
  const all = db
    .query(
      "SELECT alias, from_ms, to_ms FROM machine_idle_intervals WHERE alias = $alias ORDER BY from_ms",
    )
    .all({ alias });
  db.close();
  return all;
};

describe("the sweep counts idle time", () => {
  test("a poll adds only the time since the last count", async () => {
    const r = rig();
    r.seed("a", at(0));
    await r.poll(5);
    expect(rows(r.path)).toEqual([{ alias: "a", from_ms: at(0), to_ms: at(5) }]);
    expect(day("a", r.store)).toBe(5);
    await r.poll(10);
    expect(rows(r.path)).toEqual([
      { alias: "a", from_ms: at(0), to_ms: at(5) },
      { alias: "a", from_ms: at(5), to_ms: at(10) },
    ]);
    expect(day("a", r.store)).toBe(10);
  });

  test("a busy poll adds no row, and the next idle stretch starts at idle_since", async () => {
    const r = rig();
    r.seed("a", at(0));
    await r.poll(5);
    await r.poll(10);
    r.setBusy(true);
    await r.poll(12);
    expect(rows(r.path)).toHaveLength(2);
    r.setBusy(false);
    r.store.setMachinePower({
      machine: "a",
      state: "running",
      changed_at: at(-60),
      idle_polls: 1,
      idle_since: at(15),
    });
    await r.poll(20);
    expect(rows(r.path).at(-1)).toEqual({ alias: "a", from_ms: at(15), to_ms: at(20) });
    expect(day("a", r.store)).toBe(15);
  });

  test("a poll at the latest to_ms adds no row", async () => {
    const r = rig();
    r.seed("a", at(0));
    await r.poll(5);
    r.seed("a", at(0));
    await r.poll(5);
    expect(rows(r.path)).toHaveLength(1);
  });

  test("two aliases on two projects count 5 each; a stopped or empty one adds none", async () => {
    const r = rig();
    r.seed("a", at(0));
    r.seed("b", at(0));
    await r.poll(5);
    expect(day("a", r.store)).toBe(5);
    expect(day("b", r.store)).toBe(5);
    const stopped = rig("TERMINATED");
    stopped.seed("a", at(0));
    await stopped.poll(5);
    expect(rows(stopped.path)).toEqual([]);
    const fresh = rig();
    fresh.store.setMachinePower({
      machine: "a",
      state: "running",
      changed_at: at(-60),
      idle_polls: 0,
      idle_since: null,
    });
    fresh.store.setMachinePower({
      machine: "b",
      state: "running",
      changed_at: at(-60),
      idle_polls: 0,
      idle_since: null,
    });
    await fresh.poll(5);
    expect(rows(fresh.path, "a")).toEqual([]);
    expect(rows(fresh.path, "b")).toEqual([]);
  });

  test("the sweep makes no stop, resume or delete call and imports none", async () => {
    const r = rig();
    r.seed("a", at(0), at(-1));
    await r.poll(5);
    expect(r.calls()).toBe(0);
    // The sweep imports its store, session checks, session lock and idle-stop helpers.
    expect(importsOf("src/machines/sweep.ts")).toEqual([
      "../core/config.ts",
      "../core/store.ts",
      "../sessions/gone-check.ts",
      "../sessions/ref.ts",
      "../sessions/relocate.ts",
      "../sessions/spawn.ts",
      "./idle.ts",
      "./stop.ts",
      "./types.ts",
    ]);
    expect(
      importsOf("src/core/store.ts").filter((m) => /stop|resume|delete|machines/i.test(m)),
    ).toEqual([]);
  });
});

describe("the idle interval store", () => {
  test("retention deletes rows ended 24 h ago and clips the window", () => {
    const clock = new FakeClock(T0);
    const path = join(tempDir(), "d.db");
    const s = open(path, clock);
    const now = T0;
    s.addIdleInterval("a", now - 25 * HOUR - 30 * MIN, now - 25 * HOUR);
    s.addIdleInterval("b", now - 24 * HOUR - 5 * MIN, now - 24 * HOUR);
    expect(rows(path, "b")).toHaveLength(1);
    expect(rows(path)).toEqual([]);
    clock.advance(0);
    s.addIdleInterval("a", now - 23 * HOUR - 20 * MIN, now - 23 * HOUR);
    expect(rows(path, "b")).toEqual([]);
    expect(rows(path)).toEqual([
      { alias: "a", from_ms: now - 23 * HOUR - 20 * MIN, to_ms: now - 23 * HOUR },
    ]);
    s.addIdleInterval("c", now - 24 * HOUR - 10 * MIN, now - 23 * HOUR - 50 * MIN);
    expect(s.idleMinutes("c", now - 24 * HOUR, now)).toBe(10);
    s.addIdleInterval("d", now - MIN, now + 4 * MIN);
    expect(s.idleMinutes("d", now - 24 * HOUR, now)).toBe(1);
    s.addIdleInterval("e", now + MIN, now + 4 * MIN);
    expect(s.idleMinutes("e", now - 24 * HOUR, now)).toBe(0);
    s.close();
  });

  test("a failed insert deletes no row and adds none", () => {
    const clock = new FakeClock(T0);
    const path = join(tempDir(), "d.db");
    const s = open(path, clock);
    s.addIdleInterval("a", T0 - 26 * HOUR, T0 - 25 * HOUR);
    const db = new Database(path);
    db.run(
      `CREATE TRIGGER boom BEFORE INSERT ON machine_idle_intervals
       WHEN NEW.alias = 'x' BEGIN SELECT RAISE(ABORT, 'injected'); END`,
    );
    db.close();
    expect(() => s.addIdleInterval("x", T0 - HOUR, T0)).toThrow();
    expect(rows(path)).toEqual([{ alias: "a", from_ms: T0 - 26 * HOUR, to_ms: T0 - 25 * HOUR }]);
    expect(rows(path, "x")).toEqual([]);
    s.close();
  });

  test("the minutes survive a reopen, and a database from before gets the table", () => {
    const clock = new FakeClock(T0);
    const path = join(tempDir(), "d.db");
    const s = open(path, clock);
    s.addIdleInterval("a", T0 - 5 * MIN, T0);
    s.close();
    const again = open(path, clock);
    expect(again.idleMinutes("a", T0 - HOUR, T0)).toBe(5);
    again.close();

    const old = join(tempDir(), "old.db");
    const db = new Database(old, { create: true, strict: true });
    for (const m of MIGRATIONS.filter((m) => m.version <= 60)) db.run(m.sql);
    db.run("PRAGMA user_version = 60");
    db.run(
      "INSERT INTO machine_power (machine, state, changed_at, idle_polls) VALUES ('m','running',1,0)",
    );
    db.close();
    const upgraded = open(old, clock);
    expect(upgraded.getMachinePower("m")?.state).toBe("running");
    upgraded.addIdleInterval("m", T0 - MIN, T0);
    expect(upgraded.idleMinutes("m", T0 - HOUR, T0)).toBe(1);
    upgraded.close();
  });
});
