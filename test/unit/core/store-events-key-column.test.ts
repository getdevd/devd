import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { MIGRATIONS, Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const Row = z.object({ data: z.string(), ev_key: z.string().nullable() });
const Sql = z.object({ sql: z.string() }).nullable();

const migration = MIGRATIONS.find((m) => m.version === 126);

function open(): { store: Store; path: string } {
  const path = join(tempDir(), "devd.db");
  const res = Store.open(path, new FakeClock(5_000));
  if (!res.ok) throw new Error(res.error.kind);
  return { store: res.value, path };
}

/** The rows of a legacy store: written by another writer, so with no stored key. */
function legacyRows(db: Database, n: number): void {
  const ins = db.prepare("INSERT INTO events (at, kind, data) VALUES (1, 'tick.flag', ?)");
  for (let i = 0; i < n; i++) {
    if (i % 4 === 0) ins.run(JSON.stringify({ key: `k${i % 7}` }));
    else if (i % 4 === 1) ins.run(JSON.stringify({ other: i }));
    else if (i % 4 === 2) ins.run(JSON.stringify({ key: i }));
    else ins.run("{not json");
  }
}

describe("events ev_key column (migration 126)", () => {
  test("the migration fills the column as the old index keyed it", () => {
    expect(migration).toBeDefined();
    const { store, path } = open();
    store.close();
    const db = new Database(path);
    legacyRows(db, 200);
    migration?.after?.(db, 0);
    const keyed = z.array(Row).parse(db.query("SELECT data, ev_key FROM events").all());
    expect(keyed.length).toBe(200);
    for (const r of keyed) {
      let want: string | null = null;
      try {
        const k = JSON.parse(r.data).key;
        want = typeof k === "string" ? k : null;
      } catch {
        want = null;
      }
      expect(r.ev_key).toBe(want);
    }
    db.close();
    const again = Store.open(path, new FakeClock(5_000));
    if (!again.ok) throw new Error(again.error.kind);
    expect(again.value.eventsWithKey("tick.flag", "k0").length).toBe(
      keyed.filter((r) => r.ev_key === "k0").length,
    );
    expect(again.value.eventsWithKey("tick.flag", "0")).toEqual([]);
  });

  test("appendEvent stores a text key, and none for another type", () => {
    const { store, path } = open();
    const a = store.appendEvent("tick.flag", { key: "x" });
    const b = store.appendEvent("tick.flag", { key: 5 });
    const c = store.appendEvent("tick.flag", { other: 1 });
    store.close();
    const db = new Database(path, { readonly: true });
    const get = (id: number) => db.query("SELECT * FROM events WHERE id = ?").get(id);
    expect(get(a)).toMatchObject({ ev_key: "x" });
    expect(get(b)).toMatchObject({ ev_key: null });
    expect(get(c)).toMatchObject({ ev_key: null });
  });

  test("the migration drops the old expression index and a second run changes nothing", () => {
    expect(migration).toBeDefined();
    const { store, path } = open();
    store.close();
    const db = new Database(path);
    db.run("DROP INDEX events_kind_key");
    db.run(
      "CREATE INDEX events_kind_key ON events (kind, json_extract(data, '$.key')) WHERE json_valid(data)",
    );
    legacyRows(db, 40);
    migration?.after?.(db, 0);
    const sqlOf = () =>
      Sql.parse(db.query("SELECT sql FROM sqlite_master WHERE name = 'events_kind_key'").get());
    expect(sqlOf()).toBeNull();
    for (const i of migration?.indexes ?? []) db.run(i.sql);
    expect(sqlOf()?.sql).not.toContain("json_extract");
    const snap = () => JSON.stringify(db.query("SELECT id, ev_key FROM events ORDER BY id").all());
    const before = snap();
    migration?.after?.(db, 0);
    expect(snap()).toBe(before);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
  });
});
