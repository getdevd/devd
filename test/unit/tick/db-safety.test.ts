import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { BACKUPS_KEPT, dbSafetyDaily, integrityOk } from "../../../src/tick/db-safety.ts";
import { tempDir } from "../../helpers/tmp.ts";

const DAY = 24 * 60 * 60 * 1000;
const SIX_HOURS = 6 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 11, 10, 3, 0, 0);

function world() {
  const dir = tempDir();
  const clock = new FakeClock(T0);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.appendEvent("seed", { secret_row_value: "hunter2-row-value" });
  const backupDir = join(dir, "backups");
  const state = { version: "1.0.0" };
  const run = () =>
    dbSafetyDaily({
      store,
      backupDir,
      now: clock.now(),
      version: state.version,
      compress: () => {},
    });
  const files = () => (existsSync(backupDir) ? readdirSync(backupDir).sort() : []);
  const ownerTexts = () =>
    store
      .messagesOf(["em", "owner"])
      .filter((m) => m.text.includes("database check failed"))
      .map((m) => m.text);
  return { dir, clock, store, backupDir, run, files, ownerTexts, state };
}

describe("the daily step on a healthy store", () => {
  test("writes one verified backup and keeps the 3 newest", () => {
    const w = world();
    expect(w.run()).toBe("ok");
    expect(w.files()).toHaveLength(1);
    expect(integrityOk(join(w.backupDir, w.files()[0] ?? ""))).toBe(true);
    const first = w.files()[0];
    for (let i = 0; i < 4; i++) {
      w.clock.advance(DAY + 1000);
      expect(w.run()).toBe("ok");
    }
    expect(w.files()).toHaveLength(BACKUPS_KEPT);
    // The oldest backup is gone: the three that stay are the newest.
    expect(w.files()).not.toContain(first);
    expect(w.ownerTexts()).toEqual([]);
  });

  test("runs once in 6 hours and again after them", () => {
    const w = world();
    expect(w.run()).toBe("ok");
    expect(w.run()).toBe("skipped");
    w.clock.advance(SIX_HOURS - 1);
    expect(w.run()).toBe("skipped");
    w.clock.advance(2);
    expect(w.run()).toBe("ok");
    expect(w.files()).toHaveLength(2);
  });

  test("a file of another name in the backup folder is never deleted", () => {
    const w = world();
    expect(w.run()).toBe("ok");
    writeFileSync(join(w.backupDir, "notes.txt"), "keep");
    for (let i = 0; i < 4; i++) {
      w.clock.advance(DAY + 1000);
      w.run();
    }
    expect(w.files()).toContain("notes.txt");
  });
});

describe("a failed verification", () => {
  test("deletes the backup, is not counted and sends one owner message", () => {
    const w = world();
    expect(w.run()).toBe("ok");
    w.clock.advance(DAY + 1000);
    // The backup of the next day is damaged as soon as it is written.
    const original = w.store.backupTo.bind(w.store);
    w.store.backupTo = (file: string) => {
      original(file);
      writeFileSync(file, "not a database, broken pages".repeat(400));
    };
    expect(w.run()).toBe("failed");
    expect(w.files()).toHaveLength(1);
    const texts = w.ownerTexts();
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain("integrity_check");
    expect(texts[0]).toContain(".db");
    expect(texts[0]).not.toContain("hunter2");
  });
});

describe("quick_check on a damaged store", () => {
  test("sends one owner message that names the file and the check and holds no row value", () => {
    const w = world();
    const healthy = w.store.quickCheck.bind(w.store);
    w.store.quickCheck = () => [
      "*** in database main ***",
      "Page 4: btreeInitPage() returns error code 11",
    ];
    expect(w.run()).toBe("failed");
    const texts = w.ownerTexts();
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain("quick_check");
    expect(texts[0]).toContain(join(w.dir, "devd.db"));
    expect(texts[0]).not.toContain("hunter2");
    // A damaged store is not backed up, and the step does not run twice in 6 hours.
    expect(w.files()).toEqual([]);
    w.store.quickCheck = healthy;
    expect(w.run()).toBe("skipped");
    expect(w.ownerTexts()).toHaveLength(1);
  });

  test("a synthetic file with broken pages fails integrity_check", () => {
    const path = join(tempDir(), "damaged.db");
    const db = new Database(path);
    db.run("PRAGMA journal_mode = DELETE");
    db.run("CREATE TABLE t (a TEXT)");
    for (let i = 0; i < 300; i++) db.run("INSERT INTO t VALUES (?)", [`row ${i} `.repeat(40)]);
    db.close();
    const bytes = new Uint8Array(readFileSync(path));
    for (let i = 4096 * 2; i < 4096 * 4; i++) bytes[i] = 0xff;
    writeFileSync(path, bytes);
    expect(integrityOk(path)).toBe(false);
  });
});

describe("review cases", () => {
  test("the backup holds the rows of the live store and passes integrity_check", () => {
    const w = world();
    expect(w.run()).toBe("ok");
    const db = new Database(join(w.backupDir, w.files()[0] ?? ""), { readonly: true });
    const row = db
      .query<{ n: number }, []>("SELECT count(*) AS n FROM events WHERE kind = 'seed'")
      .get();
    db.close();
    expect(row?.n).toBe(1);
  });

  test("a store whose quick_check throws sends the owner message", () => {
    const dir = tempDir();
    const path = join(dir, "devd.db");
    const clock = new FakeClock(T0);
    const first = Store.open(path, clock);
    if (!first.ok) throw new Error(first.error.kind);
    for (let i = 0; i < 400; i++)
      first.value.appendEvent("filler", { text: `row ${i} `.repeat(30) });
    // Closing the last connection folds the WAL into the file; then break pages of the file.
    first.value.close();
    const bytes = new Uint8Array(readFileSync(path));
    for (let i = 4096 * 6; i < 4096 * 8; i++) bytes[i] = 0xff;
    writeFileSync(path, bytes);
    // A new connection, as the next tick opens it, has no cached page.
    const opened = Store.open(path, clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    expect(() => store.quickCheck()).toThrow();
    const result = dbSafetyDaily({
      store,
      backupDir: join(dir, "backups"),
      now: clock.now(),
      version: "1.0.0",
    });
    expect(result).toBe("failed");
    const texts = store
      .messagesOf(["em", "owner"])
      .filter((m) => m.text.includes("database check failed"));
    expect(texts).toHaveLength(1);
    expect(texts[0]?.text).toContain(path);
    expect(texts[0]?.text).not.toContain("row 1 ");
    expect(existsSync(join(dir, "backups"))).toBe(false);
  });

  test("an older file with a final name is kept by name and is not checked again", () => {
    const w = world();
    for (let i = 0; i < 3; i++) {
      expect(w.run()).toBe("ok");
      w.clock.advance(DAY + 1000);
    }
    const good = w.files();
    expect(good).toHaveLength(3);
    // A broken file with a final name, newer than the good ones.
    const broken = "devd-29990101T000000Z.db";
    writeFileSync(join(w.backupDir, broken), "half of a database");
    expect(w.run()).toBe("ok");
    expect(w.ownerTexts()).toEqual([]);
    const after = w.files();
    expect(after).toHaveLength(3);
    expect(after).toContain(broken);
    // The 2 oldest good files went; the new file and the newest older ones stay by name.
    expect(after).not.toContain(good[0] ?? "");
    expect(after).not.toContain(good[1] ?? "");
  });

  test("a new version does not run the step again within 6 hours", () => {
    const w = world();
    expect(w.run()).toBe("ok");
    w.state.version = "1.0.1";
    w.clock.advance(1000);
    expect(w.run()).toBe("skipped");
    expect(w.files()).toHaveLength(1);
  });
});

describe("a failing backup never replaces a good one", () => {
  const bytes = (w: ReturnType<typeof world>) =>
    new Map(w.files().map((f) => [f, readFileSync(join(w.backupDir, f)).toString("base64")]));

  test("three good backups stay, byte for byte, and no temporary file is left", () => {
    const w = world();
    for (let i = 0; i < 3; i++) {
      expect(w.run()).toBe("ok");
      w.clock.advance(DAY + 1000);
    }
    const before = bytes(w);
    const orig = Store.prototype.backupTo;
    Store.prototype.backupTo = (f: string) => {
      writeFileSync(f, "not a database");
    };
    try {
      expect(w.run()).toBe("failed");
    } finally {
      Store.prototype.backupTo = orig;
    }
    expect(bytes(w)).toEqual(before);
  });

  test("a failing second run leaves the good file unchanged", () => {
    const w = world();
    expect(w.run()).toBe("ok");
    const before = bytes(w);
    // The next run, 6 hours later, fails.
    w.state.version = "2.0.0";
    w.clock.advance(SIX_HOURS);
    const orig = Store.prototype.backupTo;
    Store.prototype.backupTo = (f: string) => {
      writeFileSync(f, "not a database");
    };
    try {
      expect(w.run()).toBe("failed");
    } finally {
      Store.prototype.backupTo = orig;
    }
    expect(bytes(w)).toEqual(before);
  });
});
