import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { describeStoreError, LATEST_SCHEMA_VERSION, Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

async function guard() {
  const mod = await import("../../../src/core/store-guard.ts").catch(() => null);
  if (mod === null) expect(mod).not.toBeNull();
  return (mod ?? (await import("../../../src/core/store-guard.ts"))).liveStoreRefusal;
}

function storeAt(version: number): string {
  const path = join(tempDir(), "devd.db");
  const opened = Store.open(path, new FakeClock(1_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.close();
  const raw = new Database(path);
  raw.run(`PRAGMA user_version = ${version}`);
  raw.close();
  return path;
}

const BUN = "/usr/bin/bun";

describe("liveStoreRefusal", () => {
  test("refuses a source run on an older store and names the opt-in and both versions", async () => {
    const liveStoreRefusal = await guard();
    const dbPath = storeAt(LATEST_SCHEMA_VERSION - 1);
    const text = liveStoreRefusal({ execPath: BUN, env: {}, dbPath });
    expect(text).toContain("DEVD_ALLOW_SOURCE_MIGRATION");
    expect(text).toContain(String(LATEST_SCHEMA_VERSION - 1));
    expect(text).toContain(String(LATEST_SCHEMA_VERSION));
    expect(liveStoreRefusal({ execPath: BUN, env: {}, dbPath: storeAt(0) })).toContain("schema 0");
  });

  test("passes the opt-in, the installed binary, a current or newer store and no store", async () => {
    const liveStoreRefusal = await guard();
    const old = storeAt(LATEST_SCHEMA_VERSION - 1);
    expect(
      liveStoreRefusal({ execPath: BUN, env: { DEVD_ALLOW_SOURCE_MIGRATION: "1" }, dbPath: old }),
    ).toBeNull();
    expect(
      liveStoreRefusal({ execPath: "/home/u/.local/bin/devd", env: {}, dbPath: old }),
    ).toBeNull();
    for (const v of [LATEST_SCHEMA_VERSION, LATEST_SCHEMA_VERSION + 1]) {
      expect(liveStoreRefusal({ execPath: BUN, env: {}, dbPath: storeAt(v) })).toBeNull();
    }
    expect(
      liveStoreRefusal({ execPath: BUN, env: {}, dbPath: join(tempDir(), "none.db") }),
    ).toBeNull();
  });

  test("leaves the store file bytes unchanged on a refusal", async () => {
    const liveStoreRefusal = await guard();
    const dbPath = storeAt(LATEST_SCHEMA_VERSION - 1);
    const before = readFileSync(dbPath);
    expect(liveStoreRefusal({ execPath: BUN, env: {}, dbPath })).not.toBeNull();
    expect(readFileSync(dbPath).equals(before)).toBe(true);
  });
});

describe("Store.open on a newer store", () => {
  test("returns schema-too-new naming both versions and leaves the bytes unchanged", () => {
    const dbPath = storeAt(LATEST_SCHEMA_VERSION + 1);
    const before = readFileSync(dbPath);
    const opened = Store.open(dbPath, new FakeClock(1_000));
    expect(opened.ok).toBe(false);
    if (opened.ok) return;
    expect(opened.error.kind).toBe("schema-too-new");
    const text = describeStoreError(opened.error);
    expect(text).toContain(String(LATEST_SCHEMA_VERSION + 1));
    expect(text).toContain(String(LATEST_SCHEMA_VERSION));
    expect(readFileSync(dbPath).equals(before)).toBe(true);
  });
});
