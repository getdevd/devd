/**
 * The SQL that `Store.open` runs is portable: no trigger body names a table with its schema, which
 * SQLite before 3.53 refuses. The temp triggers that list touched rows still work.
 * Command: bun test test/unit/core/store-portable-sql.test.ts
 */
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { type NewBlocker, Store, type StoreOpenHooks } from "../../../src/core/store.ts";
import { loose } from "../../helpers/loose.parser.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const proto = loose<Record<string, (...a: unknown[]) => unknown>>(Database.prototype);
const originals = new Map<string, (...a: unknown[]) => unknown>();

/** Passes every statement text that a connection runs to `seen`, and may replace it. */
function watch(seen: (sql: string) => string | undefined): void {
  for (const name of ["run", "exec", "query", "prepare"]) {
    const orig = proto[name];
    if (orig === undefined) continue;
    originals.set(name, orig);
    proto[name] = function (this: Database, ...a: unknown[]) {
      if (typeof a[0] === "string") a[0] = seen(a[0]) ?? a[0];
      return orig.apply(this, a);
    };
  }
}

afterEach(() => {
  for (const [name, orig] of originals) proto[name] = orig;
  originals.clear();
});

function open(path: string, hooks: StoreOpenHooks = {}): Store {
  const opened = Store.open(path, new FakeClock(NOW), hooks);
  if (!opened.ok) throw new Error(JSON.stringify(opened.error));
  return opened.value;
}

const TRIGGER = /CREATE\s+(?:TEMP|TEMPORARY\s+)?\s*TRIGGER/i;
const QUALIFIED_WRITE =
  /\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM)\s+["`[]?\w+["`\]]?\s*\./i;

test("no trigger body writes to a table named with its schema", () => {
  const sql: string[] = [];
  watch((s) => {
    sql.push(s);
    return undefined;
  });
  open(join(tempDir("devd-portable-sql-"), "d.db")).close();
  const triggers = [...new Set(sql.filter((s) => TRIGGER.test(s)))];
  expect(triggers.length).toBeGreaterThan(6);
  const bodies = triggers.map((s) => s.slice(s.search(/\bBEGIN\b/i)));
  expect(bodies.filter((b) => QUALIFIED_WRITE.test(b))).toEqual([]);
});

const blocker = (card: string): NewBlocker => ({
  card,
  project: "p",
  cause: "c",
  detail: "d",
  remedy_kind: "config",
  remedy: "r",
  recheck: JSON.stringify({ kind: "holder-answer" }),
  stage: "todo",
  fixture: false,
  kind: "card",
  holder: "tl:p",
});

function session(store: Store, id: string) {
  store.insertSession({
    session_id: id,
    name: `eng:${id}`,
    role: "engineer",
    card_id: id,
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: `devd-session-${id}`,
    cwd: tempDir("devd-portable-sql-cwd-"),
    status: "running",
    started_at: NOW,
  });
}

const ids = (store: Store): number[] => store.listBlockers().map((b) => b.id);
const status = (store: Store, id: string): string | undefined => store.getSession(id)?.status;

/**
 * One pass that is never restarted. Both caches are filled first, then an insert, an update and a
 * delete on each table run, and a read outside any transaction follows each write.
 */
function pass(path: string) {
  // The hook hands out the guarded connection of the store, which a blocker delete needs.
  const conns: Database[] = [];
  const store = open(path, { afterIdChoice: (_table, db) => conns.push(db) });
  store.appendEvent("card.created", { card: "R-0" });
  session(store, "s1");
  session(store, "s3");
  const b1 = store.openBlocker(blocker("R-1")).blocker.id;
  const b2 = store.openBlocker(blocker("R-2")).blocker.id;
  store.beginPassReads();
  const start = { blockers: ids(store), s1: status(store, "s1"), s3: status(store, "s3") };
  // The connection of the store, for the one write that no store method makes: a blocker delete.
  store.closeBlocker(b2, "fixed", "tl-fix");
  const afterBlockerUpdate = ids(store);
  const b3 = store.openBlocker(blocker("R-3")).blocker.id;
  const afterBlockerInsert = ids(store);
  conns[0]?.run("DELETE FROM blockers WHERE id = ?", [b1]);
  const afterBlockerDelete = ids(store);
  store.recordSessionExit("s1", "done");
  const afterSessionUpdate = status(store, "s1");
  session(store, "s2");
  const afterSessionInsert = status(store, "s2");
  store.deleteSession("s3");
  const afterSessionDelete = status(store, "s3");
  store.endPassReads();
  store.close();
  return {
    start,
    afterBlockerUpdate,
    afterBlockerInsert,
    afterBlockerDelete,
    afterSessionUpdate,
    afterSessionInsert,
    afterSessionDelete,
    ids: { b1, b2, b3 },
  };
}

test("a read in a pass returns the rows of each write", () => {
  const r = pass(join(tempDir("devd-portable-sql-"), "a.db"));
  const { b1, b2, b3 } = r.ids;
  expect(r.start).toEqual({ blockers: [b1, b2], s1: "running", s3: "running" });
  expect(r.afterBlockerUpdate).toEqual([b1]);
  expect(r.afterBlockerInsert).toEqual([b1, b3]);
  expect(r.afterBlockerDelete).toEqual([b3]);
  expect(r.afterSessionUpdate).toBe("gone");
  expect(r.afterSessionInsert).toBe("running");
  expect(r.afterSessionDelete).toBeUndefined();
});

test("with the trigger bodies emptied, the same reads return the old rows", () => {
  watch((s) =>
    /CREATE TEMP TRIGGER.*pass_touched_/s.test(s)
      ? s.replace(/BEGIN.*END/s, "BEGIN SELECT 1; END")
      : undefined,
  );
  const r = pass(join(tempDir("devd-portable-sql-"), "b.db"));
  const { b1, b2 } = r.ids;
  expect(r.start).toEqual({ blockers: [b1, b2], s1: "running", s3: "running" });
  expect(r.afterBlockerUpdate).toEqual([b1, b2]);
  expect(r.afterBlockerInsert).toEqual([b1, b2]);
  expect(r.afterBlockerDelete).toEqual([b1, b2]);
  expect(r.afterSessionUpdate).toBe("running");
  expect(r.afterSessionInsert).toBeUndefined();
  expect(r.afterSessionDelete).toBe("running");
});
