import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import * as storeModule from "../../../src/core/store.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

function open(): { store: Store; path: string } {
  const path = join(tempDir(), "devd.db");
  const res = Store.open(path, new FakeClock(5_000));
  if (!res.ok) throw new Error(res.error.kind);
  return { store: res.value, path };
}

function session(n: number, over: Partial<NewSession> = {}): NewSession {
  return {
    session_id: `${String(n).padStart(8, "0")}-1111-4111-8111-111111111111`,
    name: `eng:A-${n}`,
    role: "engineer",
    card_id: `A-${n}`,
    project: null,
    machine: "hq",
    runtime: "claude",
    handle: `devd-session-${n}`,
    cwd: `/w/A-${n}`,
    status: "running",
    started_at: 7_000 + n,
    ...over,
  };
}

describe("runningSessions", () => {
  test("the query plan of the query text names sessions_live_name", () => {
    const sql = storeModule.RUNNING_SESSIONS_SQL;
    expect(typeof sql).toBe("string");
    const { store, path } = open();
    store.close();
    const db = new Database(path, { readonly: true });
    const detail = db
      .query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`)
      .all()
      .map((r) => r.detail)
      .join("; ");
    db.close();
    expect(detail).toContain("sessions_live_name");
  });

  test("returns the running and waiting sessions, oldest first", () => {
    const { store, path } = open();
    store.insertSession(session(3, { started_at: 9_000 }));
    store.insertSession(session(1, { status: "gone" }));
    store.insertSession(session(2, { status: "waiting-in-hook", started_at: 8_000 }));
    store.insertSession(session(4));
    store.close();
    const db = new Database(path);
    db.run("UPDATE sessions SET status = 'unreachable' WHERE name = 'eng:A-4'");
    db.close();
    const again = Store.open(path, new FakeClock(5_000));
    if (!again.ok) throw new Error(again.error.kind);
    expect(again.value.runningSessions().map((r) => r.name)).toEqual(["eng:A-2", "eng:A-3"]);
    again.value.close();
  });
});
