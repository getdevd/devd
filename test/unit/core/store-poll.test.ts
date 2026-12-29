import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LATEST_SCHEMA_VERSION, MIGRATIONS, Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

function store(path = join(tempDir(), "d.db")) {
  const res = Store.open(path, new FakeClock(5_000));
  if (!res.ok) throw new Error(res.error.kind);
  return res.value;
}

describe("the poll tables", () => {
  test.each([15, 16, 17, 18, 19])(
    "a version %d store opens at the latest version with its messages unchanged",
    (before) => {
      const path = join(tempDir(), "d.db");
      const db = new Database(path, { create: true, strict: true });
      // One transaction: a commit per migration is the slow part of building an old store.
      db.run("BEGIN");
      for (const m of MIGRATIONS.filter((m) => m.version <= before)) db.run(m.sql);
      db.run("COMMIT");
      db.run(`PRAGMA user_version = ${before}`);
      db.run(
        `INSERT INTO messages (kind, from_addr, to_addr, text, created_at)
       VALUES ('tell', 'em', 'owner', 'hello', 1)`,
      );
      if (before >= 16) {
        db.run(
          "INSERT INTO followups (card_id, connection, text, status, added_at) VALUES ('A-1','c1','x','open',1)",
        );
      }
      db.close();
      const s = store(path);
      expect(s.schemaVersion()).toBe(LATEST_SCHEMA_VERSION);
      expect(s.listFollowups({ connection: "c1" }).map((r) => r.text)).toEqual(
        before >= 16 ? ["x"] : [],
      );
      expect(s.followupsToTell("c1")).toEqual([]);
      expect(LATEST_SCHEMA_VERSION).toBe(151);
      expect(s.messagesOf(["owner"]).map((m) => m.text)).toEqual(["hello"]);
      expect(s.toldReadyCards("p1")).toEqual([]);
      s.close();
    },
  );
});

test("migration 67 preserves existing asks and enables durable reminders", () => {
  const path = join(tempDir(), "d.db");
  const initial = store(path);
  const ask = initial.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "tl:p",
    to: "em",
    text: "keep me",
  });
  initial.close();
  const old = new Database(path);
  const legacyHolds = MIGRATIONS.find((migration) => migration.version === 51);
  if (!legacyHolds) throw new Error("missing schema 51 migration");
  old.run(legacyHolds.sql);
  old.run("DROP TABLE unanswered_ask_alerts");
  old.run(
    "ALTER TABLE sessions DROP COLUMN repo_key; ALTER TABLE sessions DROP COLUMN clone_root; ALTER TABLE worktrees DROP COLUMN clone_root; ALTER TABLE worktrees DROP COLUMN retained",
  );
  old.run("PRAGMA user_version = 66");
  old.close();
  const upgraded = store(path);
  expect(upgraded.schemaVersion()).toBe(LATEST_SCHEMA_VERSION);
  expect(upgraded.getMessage(ask)?.text).toBe("keep me");
  upgraded.remindUnansweredEm(0);
  expect(upgraded.messagesOf(["em"]).filter((m) => m.from_addr === "poll")).toHaveLength(1);
  upgraded.close();
  const reopened = store(path);
  reopened.remindUnansweredEm(0);
  expect(reopened.messagesOf(["em"]).filter((m) => m.from_addr === "poll")).toHaveLength(1);
  reopened.close();
});

describe("recordReadyTell", () => {
  test("stores the tell to the tech lead and the row", () => {
    const s = store();
    const id = s.recordReadyTell("p1", "A-1", "card A-1 is ready");
    expect(s.getMessage(id)).toMatchObject({
      type: "message",
      from_addr: "poll",
      to_addr: "tl:p1",
      text: "card A-1 is ready",
    });
    expect(s.toldReadyCards("p1")).toEqual(["A-1"]);
    s.close();
  });

  test("a throwing addMessage leaves no row and no message", () => {
    const s = store();
    s.addMessage = () => {
      throw new Error("disk full");
    };
    expect(() => s.recordReadyTell("p1", "A-1", "x")).toThrow("disk full");
    expect(s.toldReadyCards("p1")).toEqual([]);
    expect(s.messagesOf(["tl:p1"])).toEqual([]);
    s.close();
  });

  test("a second call for the same card throws and rolls its message back", () => {
    const s = store();
    s.recordReadyTell("p1", "A-1", "first");
    expect(() => s.recordReadyTell("p1", "A-1", "second")).toThrow();
    expect(s.messagesOf(["tl:p1"]).map((m) => m.text)).toEqual(["first"]);
    expect(s.toldReadyCards("p1")).toEqual(["A-1"]);
    s.close();
  });

  test("the same card id in two projects is two rows", () => {
    const s = store();
    s.recordReadyTell("p1", "A-1", "one");
    s.recordReadyTell("p2", "A-1", "two");
    expect(s.toldReadyCards("p1")).toEqual(["A-1"]);
    expect(s.toldReadyCards("p2")).toEqual(["A-1"]);
    s.close();
  });
});

describe("forgetReadyTells", () => {
  test("keeps the listed cards and leaves other projects alone", () => {
    const s = store();
    s.recordReadyTell("p1", "A-1", "a");
    s.recordReadyTell("p1", "A-2", "b");
    s.recordReadyTell("p2", "A-1", "c");
    s.forgetReadyTells("p1", ["A-2"]);
    expect(s.toldReadyCards("p1")).toEqual(["A-2"]);
    expect(s.toldReadyCards("p2")).toEqual(["A-1"]);
    s.forgetReadyTells("p1", []);
    expect(s.toldReadyCards("p1")).toEqual([]);
    expect(s.toldReadyCards("p2")).toEqual(["A-1"]);
    s.close();
  });
});

describe("outages", () => {
  test("openOutage stores one owner message per open outage", () => {
    const s = store();
    expect(s.openOutage("p1", "down")).toBe(true);
    expect(s.openOutage("p1", "still down")).toBe(false);
    expect(s.messagesOf(["em"])).toMatchObject([{ from_addr: "poll", text: "down" }]);
    expect(s.openOutage("p2", "p2 down")).toBe(true);
    s.close();
  });

  test("clearOutage lets the next outage give a new message", () => {
    const s = store();
    s.openOutage("p1", "down");
    s.clearOutage("p1");
    expect(s.openOutage("p1", "down again")).toBe(true);
    expect(s.messagesOf(["em"])).toHaveLength(2);
    s.close();
  });

  test("a throwing addMessage leaves the outage closed", () => {
    const s = store();
    const add = s.addMessage.bind(s);
    s.addMessage = () => {
      throw new Error("disk full");
    };
    expect(() => s.openOutage("p1", "down")).toThrow("disk full");
    s.addMessage = add;
    expect(s.openOutage("p1", "down")).toBe(true);
    s.close();
  });
});

test("the unanswered reminder counts only open asks", () => {
  const s = store();
  // Answered by a later message from the recipient, with no reply_to link.
  const answered = s.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "tl:p",
    to: "em",
    text: "answered",
  });
  s.addMessage({ kind: "session-tell", type: "message", from: "em", to: "tl:p", text: "done" });
  expect(s.closeAsks()).toBe(1);
  const open = s.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "tl:r",
    to: "em",
    text: "open",
  });
  expect(s.getMessage(answered)?.closed_at).not.toBeNull();
  s.remindUnansweredEm(0);
  const notes = s.messagesOf(["em"]).filter((m) => m.from_addr === "poll");
  expect(notes.map((m) => m.text.split(".")[0])).toEqual(["unanswered: 1 requests need an answer"]);
  expect(notes[0]?.text).toContain(`Recent request IDs: ${open}.`);
  s.close();
});

test("migration 88 adds busy_at to audit_stalls and keeps its rows with busy_at null", () => {
  const path = join(tempDir(), "d.db");
  const first = Store.open(path, new FakeClock(1));
  if (!first.ok) throw new Error(first.error.kind);
  first.value.close();
  const db = new Database(path);
  db.run("ALTER TABLE audit_stalls DROP COLUMN busy_at");
  db.run(
    "INSERT INTO audit_stalls (session_id, pane_hash, since, read_failed) VALUES ('s1','h',5,1)",
  );
  db.run("PRAGMA user_version = 87");
  db.close();
  const s = Store.open(path, new FakeClock(1));
  if (!s.ok) throw new Error(s.error.kind);
  expect(s.value.schemaVersion()).toBe(151);
  expect(s.value.auditStall("s1")).toEqual({
    paneHash: "h",
    since: 5,
    readFailed: true,
    busyAt: null,
  });
  s.value.close();
});
