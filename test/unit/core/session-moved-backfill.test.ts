/** A row that the state migration placed as ended gets one `session.moved` event, once. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MIGRATIONS, Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

function open(path: string): Store {
  const opened = Store.open(path, new FakeClock(1_800_000_000_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}

test("an ended row with no move event gets one; a second open adds none", () => {
  const path = join(tempDir(), "old.db");
  const old = new Database(path, { create: true, strict: true });
  for (const m of MIGRATIONS.slice(0, 139)) {
    old.run(m.sql);
    m.after?.(old, 10);
  }
  old.run("PRAGMA user_version = 139");
  const rows = [
    { id: "ended-row", reason: "done", state: "ended", substate: "done" },
    { id: "stopped-row", reason: "stop", state: "stopped", substate: "person" },
  ];
  for (const row of rows)
    old
      .query(
        `INSERT INTO sessions (session_id, name, role, card_id, project, machine, runtime, handle,
           cwd, status, started_at, exit_reason, state, substate)
         VALUES ($id, $id, 'engineer', 'A-1', 'p', 'hq', 'claude', 'h', '/w', 'gone', 1, $reason,
           $state, $substate)`,
      )
      .run(row);
  old.close();
  const first = open(path);
  const moved = first.eventsOfKind("session.moved");
  expect(moved.map((e) => [e.data.session, e.data.to, e.data.cause])).toEqual([
    ["ended-row", "ended/done", "migration"],
  ]);
  first.close();
  expect(open(path).eventsOfKind("session.moved")).toHaveLength(1);
});
