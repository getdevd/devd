import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LATEST_SCHEMA_VERSION, Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

function open(path: string) {
  const res = Store.open(path, new FakeClock(5_000));
  if (!res.ok) throw new Error(res.error.kind);
  return res.value;
}

describe("machine power schema", () => {
  test("a new store is at the latest schema version", () => {
    const s = open(join(tempDir(), "d.db"));
    expect(s.schemaVersion()).toBe(LATEST_SCHEMA_VERSION);
    s.close();
  });

  test("a new store has the machine_power table", () => {
    const path = join(tempDir(), "d.db");
    open(path).close();
    const db = new Database(path);
    const names = db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all();
    db.close();
    expect(names).toContainEqual({ name: "machine_power" });
  });
});
