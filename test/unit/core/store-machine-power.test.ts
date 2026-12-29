import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import {
  LATEST_SCHEMA_VERSION,
  type MachinePowerRow,
  MIGRATIONS,
  Store,
} from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

function open(path: string) {
  const res = Store.open(path, new FakeClock(5_000));
  if (!res.ok) throw new Error(res.error.kind);
  return res.value;
}

describe("machine power in the store", () => {
  test("a version 20 database migrates to the latest version and keeps its rows", () => {
    const path = join(tempDir(), "d.db");
    const db = new Database(path, { create: true, strict: true });
    db.run("PRAGMA synchronous = OFF");
    for (const m of MIGRATIONS.filter((m) => m.version <= 20)) db.run(m.sql);
    db.run("PRAGMA user_version = 20");
    db.run(
      "INSERT INTO worktrees (card_id, machine, path, branch, created_at) VALUES ('A','hq','/p','b',1)",
    );
    db.close();
    const s = open(path);
    expect(s.listWorktrees()).toHaveLength(1);
    expect(s.listMachinePower()).toEqual([]);
    s.close();
    const after = new Database(path);
    expect(after.query("PRAGMA user_version").get()).toEqual({
      user_version: LATEST_SCHEMA_VERSION,
    });
    after.close();
  });

  test("set, replace, list in order, and a missing machine", () => {
    const s = open(join(tempDir(), "d.db"));
    const b: MachinePowerRow = {
      machine: "b",
      state: "running",
      changed_at: 7,
      idle_polls: 2,
      idle_since: null,
    };
    s.setMachinePower(b);
    s.setMachinePower({ machine: "a", state: "stopped", changed_at: 1, idle_polls: 0 });
    expect(s.getMachinePower("b")).toEqual(b);
    s.setMachinePower({ ...b, state: "stopping", changed_at: 9 });
    expect(s.getMachinePower("b")).toEqual({ ...b, state: "stopping", changed_at: 9 });
    expect(s.listMachinePower().map((r) => r.machine)).toEqual(["a", "b"]);
    expect(s.getMachinePower("none")).toBeNull();
    s.close();
  });

  test("the table refuses a bad state and a negative idle count", () => {
    const path = join(tempDir(), "d.db");
    open(path).close();
    const db = new Database(path, { strict: true });
    const ins = (state: string, polls: number) =>
      db.run(
        `INSERT INTO machine_power (machine, state, changed_at, idle_polls) VALUES ('m','${state}',1,${polls})`,
      );
    expect(() => ins("paused", 0)).toThrow();
    expect(() => ins("running", -1)).toThrow();
    db.close();
  });
});
