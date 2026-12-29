/** Schema 120 gives each verifier row its own name `ver:<card>` and a plain live-name index. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MIGRATIONS, Store } from "../../../src/core/store.ts";
import { addressesOf } from "../../../src/messages/address.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ENGINEER = "00000000-0000-4000-8000-000000000001";
const LIVE_VERIFIER = "00000000-0000-4000-8000-000000000002";
const GONE_VERIFIER = "00000000-0000-4000-8000-000000000003";

function insert(db: Database, id: string, status: string, verifier: boolean): void {
  db.query(
    `INSERT INTO sessions (session_id, name, role, card_id, project, machine, runtime, handle, cwd,
       status, started_at, verifier)
     VALUES ($id, 'eng:C-1', 'engineer', 'C-1', 'p1', 'hq', 'claude', $id, '/x', $status, 1, $v)`,
  ).run({ id, status, v: verifier ? 1 : null });
}

test("an upgrade from schema 111 renames every verifier row and keeps the Engineer", () => {
  const path = join(tempDir(), "old.db");
  const old = new Database(path);
  old.run("PRAGMA foreign_keys = ON");
  for (const m of MIGRATIONS.slice(0, 111)) {
    old.run(m.sql);
    m.after?.(old, 10);
  }
  old.run("PRAGMA user_version = 111");
  insert(old, ENGINEER, "running", false);
  insert(old, LIVE_VERIFIER, "running", true);
  insert(old, GONE_VERIFIER, "gone", true);
  old.close();
  const opened = Store.open(path, new FakeClock(10));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  expect(store.getSession(ENGINEER)?.name).toBe("eng:C-1");
  expect(store.getSession(LIVE_VERIFIER)?.name).toBe("ver:C-1");
  expect(store.getSession(GONE_VERIFIER)?.name).toBe("ver:C-1");
  const reach = addressesOf("ver:C-1", store, []);
  expect(reach.ok && reach.value).toContain(LIVE_VERIFIER);
  expect(reach.ok && reach.value).not.toContain(ENGINEER);
  for (const name of ["eng:C-1", "ver:C-1"])
    expect(() =>
      store.insertSession({
        session_id: crypto.randomUUID(),
        name,
        role: "engineer",
        card_id: "C-1",
        project: "p1",
        machine: "hq",
        runtime: "claude",
        handle: "h",
        cwd: "/x",
        status: "running",
        started_at: 2,
      }),
    ).toThrow();
});
