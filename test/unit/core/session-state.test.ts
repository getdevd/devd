import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MIGRATIONS, Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-000000000001";

function open(path = join(tempDir(), "devd.db")): Store {
  const opened = Store.open(path, new FakeClock(1_800_000_000_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  // The base commit has no `moveSession`: this fails by assertion there.
  expect(typeof opened.value.moveSession).toBe("function");
  return opened.value;
}

function add(store: Store, id = ID, name = "eng:A-1"): void {
  store.insertSession({
    session_id: id,
    name,
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: id,
    cwd: "/w",
    status: "running",
    started_at: 1,
  });
  // The base commit stores no state: this fails by assertion there.
  expect(store.getSession(id)).toMatchObject({ state: "running", substate: "active", seq: 1 });
}

const movedEvents = (store: Store) => store.eventsOfKind("session.moved");

test("the migration gives each old status and exit reason its state and substate", () => {
  const path = join(tempDir(), "old.db");
  const old = new Database(path, { create: true, strict: true });
  for (const m of MIGRATIONS.slice(0, 137)) {
    old.run(m.sql);
    m.after?.(old, 10);
  }
  old.run("PRAGMA user_version = 137");
  const pairs: [string, string | null][] = [
    ["running", null],
    ["waiting-in-hook", null],
    ["unreachable", null],
    ["gone", "done"],
    ["gone", "blocked"],
    ["gone", "idle"],
    ["gone", "wall-time"],
    ["gone", "stop"],
    ["gone", null],
  ];
  pairs.forEach(([status, reason], n) => {
    old
      .query(
        `INSERT INTO sessions (session_id, name, role, card_id, project, machine, runtime, handle,
           cwd, status, started_at, exit_reason)
         VALUES ($id, $name, 'engineer', 'A-1', 'p', 'hq', 'claude', 'h', '/w', $status, 1, $reason)`,
      )
      .run({ id: `s${n}`, name: `eng:A-${n}`, status, reason });
  });
  old.close();
  const store = open(path);
  const got = store.listSessions().map((r) => `${r.state}/${r.substate}/${r.seq}`);
  expect(got).toEqual([
    "running/active/1",
    "running/waiting/1",
    "running/unreachable/1",
    "ended/done/1",
    "stopped/wait/1",
    "stopped/idle/1",
    "stopped/limit/1",
    "stopped/person/1",
    "stopped/unrecorded/1",
  ]);
  store.close();
});

test("a move with the stored seq raises seq by 1 and writes one session.moved event", () => {
  const store = open();
  add(store);
  const row = store.moveSession(ID, 1, "stopped", "person", "test");
  expect(row).toMatchObject({
    state: "stopped",
    substate: "person",
    seq: 2,
    status: "gone",
    exit_reason: "stop",
  });
  const events = movedEvents(store);
  expect(events).toHaveLength(1);
  expect(events[0]?.data).toMatchObject({
    session: ID,
    from: "running/active",
    to: "stopped/person",
    cause: "test",
  });
  store.close();
});

test("a move with a stale seq changes nothing and returns the stored row", () => {
  const store = open();
  add(store);
  store.moveSession(ID, 1, "stopped", "idle", "first");
  const row = store.moveSession(ID, 1, "ended", "done", "late");
  expect(row).toMatchObject({ state: "stopped", substate: "idle", seq: 2 });
  expect(movedEvents(store)).toHaveLength(1);
  store.close();
});

test("a move outside the table throws and leaves the row", () => {
  const store = open();
  add(store);
  store.moveSession(ID, 1, "ended", "card-closed", "end");
  expect(() => store.moveSession(ID, 2, "stopped", "person", "bad")).toThrow();
  expect(() => store.moveSession(ID, 2, "running", "done", "bad")).toThrow();
  expect(store.getSession(ID)).toMatchObject({ state: "ended", substate: "card-closed", seq: 2 });
  expect(movedEvents(store)).toHaveLength(1);
  store.close();
});

test("a failing event write leaves state and seq as before", () => {
  const store = open();
  add(store);
  const write = store.appendEvent.bind(store);
  store.appendEvent = (kind: string, data: Record<string, never>) => {
    if (kind === "session.moved") throw new Error("event write failed");
    return write(kind, data);
  };
  expect(() => store.moveSession(ID, 1, "stopped", "person", "x")).toThrow("event write failed");
  expect(store.getSession(ID)).toMatchObject({
    state: "running",
    substate: "active",
    seq: 1,
    status: "running",
    exit_reason: null,
  });
  store.close();
});

test("the exit, resume and status writers move the state through moveSession", () => {
  const store = open();
  add(store);
  store.setSessionLive(ID, "waiting-in-hook");
  expect(store.getSession(ID)).toMatchObject({ state: "running", substate: "waiting" });
  store.markSessionUnreachable(ID, {
    error: "e",
    power_state: null,
    last_activity_at: null,
    liveness: null,
  });
  expect(store.getSession(ID)).toMatchObject({ substate: "unreachable", status: "unreachable" });
  store.markSessionReachable(ID);
  expect(store.getSession(ID)).toMatchObject({ substate: "waiting", status: "waiting-in-hook" });
  expect(store.recordSessionExit(ID, "wall-time")).toBe(true);
  expect(store.getSession(ID)).toMatchObject({ state: "stopped", substate: "limit" });
  expect(store.markSessionResumed(ID)).toBe(true);
  expect(store.getSession(ID)).toMatchObject({ state: "running", substate: "active" });
  expect(movedEvents(store).map((e) => e.data.to)).toEqual([
    "running/waiting",
    "running/unreachable",
    "running/waiting",
    "stopped/limit",
    "running/active",
  ]);
  store.close();
});

test("no statement outside moveSession and the migration writes state, status or exit_reason", () => {
  const source = readFileSync(join(import.meta.dir, "../../../src/core/store.ts"), "utf8");
  const migrations = source.indexOf("export const MIGRATIONS");
  const end = source.indexOf("export const LATEST_SCHEMA_VERSION");
  const outside = source.slice(0, migrations) + source.slice(end);
  const updates = [...outside.matchAll(/UPDATE sessions SET([^`"]*?)(WHERE|`|")/gs)].map(
    (m) => m[1],
  );
  const writers = updates.filter((u) => /\b(state|substate|status|exit_reason)\s*=/.test(u ?? ""));
  // Only moveSession writes the columns.
  expect(writers).toHaveLength(1);
  expect(writers[0]).toContain("seq = seq + 1");
});
