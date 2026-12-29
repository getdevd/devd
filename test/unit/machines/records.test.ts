import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { err } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { readPowerRecords } from "../../../src/machines/records.ts";
import { tempDir } from "../../helpers/tmp.ts";

function counted(path: string) {
  const state = { closes: 0 };
  const open = () => {
    const res = Store.open(path, new FakeClock(1));
    if (!res.ok) return res;
    const store = res.value;
    const close = store.close.bind(store);
    store.close = () => {
      state.closes += 1;
      close();
    };
    return res;
  };
  return { open, state };
}

describe("readPowerRecords", () => {
  test("reads the rows and closes once", () => {
    const path = join(tempDir(), "d.db");
    const s = Store.open(path, new FakeClock(1));
    if (!s.ok) throw new Error("open");
    s.value.setMachinePower({ machine: "a", state: "running", changed_at: 1, idle_polls: 0 });
    s.value.setMachinePower({ machine: "b", state: "stopped", changed_at: 2, idle_polls: 0 });
    s.value.close();
    const { open, state } = counted(path);
    const res = readPowerRecords(open);
    expect(res.records.map((r) => r.machine)).toEqual(["a", "b"]);
    expect(res.note).toBeNull();
    expect(state.closes).toBe(1);
  });

  test("a failing read gives no records, a note and one close", () => {
    const path = join(tempDir(), "d.db");
    const s = Store.open(path, new FakeClock(1));
    if (!s.ok) throw new Error("open");
    s.value.close();
    const raw = new Database(path);
    raw.run("DROP TABLE machine_power");
    raw.close();
    const { open, state } = counted(path);
    // Opening migrates nothing (already at 21), so the read hits the missing table.
    const res = readPowerRecords(open);
    expect(res.records).toEqual([]);
    expect(res.note).toStartWith("power records unreadable:");
    expect(state.closes).toBe(1);
  });

  test("an open error gives no records and closes nothing", () => {
    const res = readPowerRecords(() => err({ kind: "open-failed", detail: "boom" }));
    expect(res.records).toEqual([]);
    expect(res.note).toBe("power records unreadable: could not open the database: boom");
  });
});
