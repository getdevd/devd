import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MIGRATIONS, Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const REASONS: readonly (string | null)[] = [null, "done", "stop", "wall-time", "blocked", "idle"];

function insert(db: Database, id: string, reason: string | null): void {
  db.run(
    `INSERT INTO sessions (session_id, name, role, machine, runtime, handle, cwd, status, started_at, exit_reason)
     VALUES (?, ?, 'engineer', 'hq', 'fake', ?, '/w', 'gone', 1, ?)`,
    [id, `eng:${id}`, id, reason],
  );
}

test("a store from before `ended` keeps every exit_reason and then accepts `ended`", () => {
  const path = join(tempDir(), "d.db");
  const db = new Database(path, { create: true, strict: true });
  for (const m of MIGRATIONS.filter((x) => x.version < 139)) {
    db.run(m.sql);
    m.after?.(db, 0);
  }
  db.run("PRAGMA user_version = 138");
  for (const [i, r] of REASONS.entries()) insert(db, `s${i}`, r);
  expect(() => insert(db, "bad", "ended")).toThrow();
  db.close();

  const res = Store.open(path, new FakeClock(5_000));
  if (!res.ok) throw new Error(res.error.kind);
  res.value.close();

  const raw = new Database(path);
  const kept = raw.query("SELECT session_id, exit_reason FROM sessions ORDER BY session_id").all();
  expect(kept).toEqual(REASONS.map((r, i) => ({ session_id: `s${i}`, exit_reason: r })));
  expect(() => insert(raw, "new", "ended")).not.toThrow();
  expect(raw.query("SELECT exit_reason FROM sessions WHERE session_id = 'new'").get()).toEqual({
    exit_reason: "ended",
  });
  raw.close();
});
