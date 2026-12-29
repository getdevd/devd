/** `messages.close_reason` holds only the five values: migration, triggers and types. */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import * as storeModule from "../../../src/core/store.ts";
import { MIGRATIONS, Store } from "../../../src/core/store.ts";

/** Read by name: on code without the list the test fails by assertion, not by a missing import. */
const listed: readonly string[] = Reflect.get(storeModule, "CLOSE_REASONS") ?? [];

import { tempDir } from "../../helpers/tmp.ts";

const BEFORE = 131;
const INSERT = `INSERT INTO messages (type, from_addr, to_addr, text, created_at, closed_at, close_reason)
  VALUES ('ask', 'a', 'b', 't', 1, ?, ?)`;

function oldDb(): string {
  const path = join(tempDir(), "devd.db");
  const db = new Database(path, { create: true });
  for (const m of MIGRATIONS.filter((x) => x.version <= BEFORE)) {
    db.run(m.sql);
    m.after?.(db, 1, { world: undefined });
    db.run(`PRAGMA user_version = ${m.version}`);
  }
  db.run(INSERT, [5, "sandbox verifier retry"]);
  db.run(INSERT, [6, "sandbox verifier retry"]);
  db.run(INSERT, [7, "answered"]);
  db.run(INSERT, [null, null]);
  db.close();
  return path;
}

describe("the close reason migration", () => {
  test("rewrites the bad rows to settled, keeps closed_at and records each change", () => {
    const path = oldDb();
    const opened = Store.open(path, new FakeClock(1000));
    if (!opened.ok) throw new Error(opened.error.kind);
    opened.value.close();
    const db = new Database(path, { readonly: true });
    const rows = db.query("SELECT id, closed_at, close_reason FROM messages ORDER BY id").all();
    expect(rows).toEqual([
      { id: 1, closed_at: 5, close_reason: "settled" },
      { id: 2, closed_at: 6, close_reason: "settled" },
      { id: 3, closed_at: 7, close_reason: "answered" },
      { id: 4, closed_at: null, close_reason: null },
    ]);
    const events = db
      .query(
        `SELECT json_extract(data, '$.id') AS id, json_extract(data, '$.old') AS old
         FROM events WHERE kind = 'message.close-reason-normalised' ORDER BY id`,
      )
      .all();
    expect(events).toEqual([
      { id: 1, old: "sandbox verifier retry" },
      { id: 2, old: "sandbox verifier retry" },
    ]);
    db.close();
  });

  test("raw SQL with another value aborts; the five values and null pass", () => {
    const path = oldDb();
    const opened = Store.open(path, new FakeClock(1000));
    if (!opened.ok) throw new Error(opened.error.kind);
    opened.value.close();
    const db = new Database(path);
    expect(() =>
      db.run("UPDATE messages SET close_reason = 'sandbox verifier retry' WHERE id = 3"),
    ).toThrow();
    expect(() => db.run(INSERT, [1, "sandbox verifier retry"])).toThrow();
    for (const reason of [...listed, null]) {
      db.run("UPDATE messages SET close_reason = ? WHERE id = 3", [reason]);
      db.run(INSERT, [1, reason]);
    }
    db.close();
  });
});

describe("the close reason type", () => {
  test("CLOSE_REASONS has the five values and closeOwnerMessage takes only those", () => {
    expect([...listed]).toEqual(["answered", "settled", "sender-gone", "expired", "card-finished"]);
    const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(1000));
    if (!opened.ok) throw new Error(opened.error.kind);
    // @ts-expect-error "x" is not a CloseReason
    expect(opened.value.closeOwnerMessage(1, "x")).toBe("unknown");
    opened.value.close();
  });
});
