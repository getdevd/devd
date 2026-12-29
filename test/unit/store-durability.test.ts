import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../src/core/clock.ts";
import { Store } from "../../src/core/store.ts";
import { tempDir } from "../helpers/tmp.ts";

const pragma = (path: string, name: string): unknown => {
  const db = new Database(path);
  try {
    return Object.values(db.query(`PRAGMA ${name}`).get() ?? {})[0];
  } finally {
    db.close();
  }
};

describe("the open of the store", () => {
  test("sets WAL on the file; the connection has synchronous FULL and a busy timeout", () => {
    const path = join(tempDir(), "devd.db");
    const opened = Store.open(path, new FakeClock(1), { busyTimeoutMs: 4321 });
    if (!opened.ok) throw new Error(opened.error.kind);
    const line = Reflect.get(opened.value, "durabilityLine");
    expect(typeof line).toBe("function");
    expect(line.call(opened.value)).toBe("journal_mode=wal synchronous=2 busy_timeout=4321");
    // The journal mode belongs to the file; a fresh connection reads it.
    expect(pragma(path, "journal_mode")).toBe("wal");
    opened.value.close();
  });

  const cases: [setting: "synchronous" | "busy_timeout" | "journal_mode", value: string][] = [
    ["synchronous", "OFF"],
    ["busy_timeout", "7"],
    ["journal_mode", "DELETE"],
  ];
  for (const [setting, value] of cases) {
    test(`a setting that does not take (${setting}) makes the open return an error`, () => {
      const path = join(tempDir(), "devd.db");
      const opened = Store.open(path, new FakeClock(1), {
        settingOverride: { [setting]: value },
      });
      expect(opened.ok).toBe(false);
      if (opened.ok) return;
      expect(opened.error.kind).toBe("open-failed");
      expect(JSON.stringify(opened.error)).toContain(setting);
    });
  }
});
