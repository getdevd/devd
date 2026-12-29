import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store, type StoreOpenHooks } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SHA = "a".repeat(40);
const USAGE = {
  input_tokens: 0,
  output_tokens: 0,
  cache_creation_tokens: 0,
  cache_read_tokens: 0,
};

function open(hooks: StoreOpenHooks = {}): Store {
  const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(1_000), hooks);
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}

function rows(store: Store, table: string): number {
  const raw = new Database(store.path, { readonly: true });
  try {
    return raw.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n ?? -1;
  } finally {
    raw.close();
  }
}

/** The writes that insert one row of each guarded table. */
const WRITES: Record<string, (s: Store) => void> = {
  events: (s) => void s.appendEvent("probe", { n: 1 }),
  messages: (s) =>
    void s.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "eng:A-1",
      to: "tl:p",
      text: "which order?",
    }),
  pmv_verdicts: (s) =>
    void s.recordPmvVerdict(
      {
        card_id: CardId.parse("MOX-9"),
        commit_sha: SHA,
        verdict: "PASS",
        criteria: "[]",
      },
      USAGE,
    ),
};

describe("the write guard", () => {
  for (const table of Object.keys(WRITES)) {
    test(`${table}: a stale id is refused, the store stays as it was`, () => {
      let raise = false;
      const store = open({
        afterIdChoice: (t, db) => {
          if (!raise || t !== table) return;
          // Another process commits a higher id after this write chose its own.
          if (table === "events")
            db.run("INSERT INTO events (id, at, kind, data) VALUES (999, 0, 'peer', '{}')");
          else if (table === "messages")
            db.run(
              "INSERT INTO messages (id, type, from_addr, to_addr, text, created_at) VALUES (999, 'message', 'a', 'b', 't', 0)",
            );
          else
            db.run(
              "INSERT INTO pmv_verdicts (rowid, card_id, commit_sha, verdict, criteria, at) VALUES (999, 'X', 'y', 'PASS', '[]', 0)",
            );
        },
      });
      WRITES[table]?.(store);
      const before = rows(store, table);
      raise = true;
      let caught: unknown;
      try {
        WRITES[table]?.(store);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(caught).toMatchObject({ table, name: "StaleIdError" });
      expect(caught).toMatchObject({ id: expect.any(Number) });
      expect(rows(store, table)).toBe(before);
      raise = false;
      WRITES[table]?.(store);
      expect(rows(store, table)).toBe(before + (table === "pmv_verdicts" ? 0 : 1));
      store.close();
    });
  }

  test("a write with a higher id succeeds and ids keep rising", () => {
    const store = open();
    const ids = [1, 2, 3].map(() => store.appendEvent("probe", {}));
    expect(ids[1]).toBe((ids[0] ?? 0) + 1);
    expect(ids[2]).toBe((ids[1] ?? 0) + 1);
    store.close();
  });
});

function opened(mode: "write" | "read-only"): { store: Store; logger: MemoryLogger } {
  const path = join(tempDir(), "devd.db");
  const first = Store.open(path, new FakeClock(1_000));
  if (!first.ok) throw new Error("open");
  const logger = new MemoryLogger(new FakeClock(5));
  if (mode === "read-only") {
    const reader = Store.openReadOnly(path, new FakeClock(1_000), { logger });
    if (!reader.ok) throw new Error("open");
    return { store: reader.value, logger };
  }
  first.value.close();
  const again = Store.open(path, new FakeClock(1_000), { logger });
  if (!again.ok) throw new Error("open");
  return { store: again.value, logger };
}

function openLine(logger: MemoryLogger) {
  const line = logger.lines.find((l) => l.kind === "store_open");
  expect(line).toBeDefined();
  return line?.kind === "store_open" ? line : null;
}

describe("the open log", () => {
  test("a writable open logs the files, the pid and the flags, and no secret", () => {
    const { store, logger } = opened("write");
    const line = openLine(logger);
    expect(line).toMatchObject({ pid: process.pid, mode: "write" });
    expect(line?.flags).toContain("readwrite");
    expect(line?.files.db?.ino).toBeGreaterThan(0);
    expect(line?.files.wal?.ino).toBeGreaterThan(0);
    expect(line?.files.shm?.ino).toBeGreaterThan(0);
    expect(Object.keys(line ?? {}).sort()).toEqual(
      ["at", "files", "flags", "kind", "mode", "path", "pid"].sort(),
    );
    store.close();
  });

  test("a read-only open logs the same fields", () => {
    const { store, logger } = opened("read-only");
    const line = openLine(logger);
    expect(line).toMatchObject({ pid: process.pid, mode: "read-only", flags: ["readonly"] });
    expect(line?.files.db?.ino).toBeGreaterThan(0);
    store.close();
  });

  test("a store with no logger writes the line to devd.log beside the file", () => {
    const dir = tempDir();
    const made = Store.open(join(dir, "devd.db"), new FakeClock(1_000));
    if (!made.ok) throw new Error("open");
    expect(existsSync(join(dir, "devd.log"))).toBe(true);
    const text = existsSync(join(dir, "devd.log"))
      ? readFileSync(join(dir, "devd.log"), "utf8")
      : "";
    expect(text).toContain('"kind":"store_open"');
    made.value.close();
  });
});
