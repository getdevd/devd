import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { dbSafetyDaily } from "../../../src/tick/db-safety.ts";
import { tempDir } from "../../helpers/tmp.ts";

const DISK_FLOOR_BYTES = 1024 ** 3;

function open(dir: string, free: { n: number }) {
  const r = Store.open(join(dir, "devd.db"), new FakeClock(Date.UTC(2026, 11, 10)), {
    freeBytes: () => free.n,
  });
  if (!r.ok) throw new Error(r.error.kind);
  return r.value;
}

describe("the disk floor", () => {
  test("a write is refused under 1 GiB free, reads work, writes resume above", () => {
    const free = { n: DISK_FLOOR_BYTES * 2 };
    const store = open(tempDir(), free);
    store.appendEvent("a", { x: 1 });
    free.n = DISK_FLOOR_BYTES - 1;
    expect(() => store.appendEvent("b", {})).toThrow(/floor of 1 GiB/);
    expect(() => store.atomicallyNow(() => store.appendEvent("c", {}))).toThrow(/floor/);
    expect(store.quickCheck()).toEqual(["ok"]);
    expect(store.newestEventOfKind("a")?.data.x).toBe(1);
    expect(store.newestEventOfKind("b")).toBeNull();
    free.n = DISK_FLOOR_BYTES;
    store.appendEvent("b", {});
  });

  test("under the floor a new store is not created, and an existing store opens for reads", () => {
    const dir = tempDir();
    // beforeWritableOpen keeps the test setup from pre-copying a store template.
    const low = { freeBytes: () => DISK_FLOOR_BYTES - 1, beforeWritableOpen: () => {} };
    const clock = new FakeClock(Date.UTC(2026, 11, 10));
    const fresh = Store.open(join(dir, "new.db"), clock, low);
    expect(fresh.ok).toBe(false);
    open(dir, { n: DISK_FLOOR_BYTES * 2 }).appendEvent("a", { x: 1 });
    const again = Store.open(join(dir, "devd.db"), clock, low);
    if (!again.ok) throw new Error(again.error.kind);
    expect(again.value.newestEventOfKind("a")?.data.x).toBe(1);
    expect(() => again.value.appendEvent("b", {})).toThrow(/floor of 1 GiB/);
  });

  test("the daily backup is skipped under the floor and records nothing", () => {
    const free = { n: DISK_FLOOR_BYTES - 1 };
    const dir = tempDir();
    const store = open(dir, { n: DISK_FLOOR_BYTES * 2 });
    const low = open(dir, free);
    const backupDir = join(dir, "backups");
    const deps = { store: low, backupDir, now: Date.UTC(2026, 11, 10), version: "1" };
    expect(dbSafetyDaily(deps)).toBe("skipped");
    expect(store.newestEventOfKind("db-safety.ran")).toBeNull();
  });
});
