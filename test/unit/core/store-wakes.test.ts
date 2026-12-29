import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import {
  LATEST_SCHEMA_VERSION,
  MIGRATIONS,
  type NewSession,
  Store,
} from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

function open(path = join(tempDir(), "d.db"), clock = new FakeClock(1_000)) {
  const res = Store.open(path, clock);
  if (!res.ok) throw new Error(res.error.kind);
  return { s: res.value, clock };
}

const tell = (s: Store, to = "tl:p1") =>
  s.addMessage({ kind: "owner-line", type: "message", from: "owner", to, text: "x" });

describe("the wake tables", () => {
  test("a version 22 store opens at the latest version and keeps its messages", () => {
    const path = join(tempDir(), "d.db");
    const db = new Database(path, { create: true, strict: true });
    db.run("BEGIN");
    for (const m of MIGRATIONS.filter((m) => m.version <= 22)) db.run(m.sql);
    db.run("COMMIT");
    db.run("PRAGMA user_version = 22");
    db.run(
      "INSERT INTO messages (kind, from_addr, to_addr, text, created_at) VALUES ('tell','em','owner','hi',1)",
    );
    db.close();
    const { s } = open(path);
    expect(s.schemaVersion()).toBe(LATEST_SCHEMA_VERSION);
    expect(s.getMessage(1)?.text).toBe("hi");
    expect(s.lastWakeAt("a")).toBeNull();
    s.recordWake("a", [1]);
    expect(s.lastWakeAt("a")).toBe(1_000);
    expect(s.recordWakeCap("a", "owner", "capped")).toBe(true);
    expect(s.wakeCappedAt("a")).toBe(1_000);
    s.close();
  });
});

describe("wake log", () => {
  test("lastWakeAt and wakesAfter count the wakes of one session", () => {
    const { s, clock } = open();
    expect(s.lastWakeAt("a")).toBeNull();
    s.recordWake("a", []);
    clock.advance(500);
    s.recordWake("a", []);
    s.recordWake("b", []);
    expect(s.lastWakeAt("a")).toBe(1_500);
    expect(s.wakesAfter("a", 0)).toBe(2);
    // The window is exclusive: a wake exactly at `since` is outside it.
    expect(s.wakesAfter("a", 1_000)).toBe(1);
    expect(s.wakesAfter("a", 1_500)).toBe(0);
    expect(s.wakesAfter("b", 0)).toBe(1);
    s.close();
  });
});

describe("wake caps", () => {
  test("recordWakeCap stores one tell and marks the session; a second call stores nothing", () => {
    const { s, clock } = open();
    expect(s.wakeCappedAt("a")).toBeNull();
    expect(s.recordWakeCap("a", "owner", "capped")).toBe(true);
    clock.advance(10);
    expect(s.recordWakeCap("a", "owner", "capped again")).toBe(false);
    expect(s.wakeCappedAt("a")).toBe(1_000);
    expect(s.pendingMessages(["em"]).map((m) => m.text)).toEqual(["capped"]);
    s.close();
  });

  test("liftWakeCap clears the mark only; the wake log stays", () => {
    const { s } = open();
    s.recordWake("a", []);
    s.recordWake("b", []);
    s.recordWakeCap("a", "owner", "capped");
    s.liftWakeCap("a");
    expect(s.wakeCappedAt("a")).toBeNull();
    expect(s.wakesAfter("a", 0)).toBe(1);
    expect(s.wakesAfter("b", 0)).toBe(1);
    s.close();
  });

  test("hasAckSince sees an ack at or after the time, for the given addresses", () => {
    const { s, clock } = open();
    const early = tell(s);
    const other = tell(s, "tl:p2");
    clock.advance(100);
    s.ackMessages([early], ["tl:p1"]);
    clock.advance(100);
    s.ackMessages([other], ["tl:p2"]);
    expect(s.hasAckSince(["tl:p1"], 1_100)).toBe(true);
    expect(s.hasAckSince(["tl:p1"], 1_101)).toBe(false);
    expect(s.hasAckSince(["tl:p1", "tl:p2"], 1_101)).toBe(true);
    expect(s.hasAckSince(["nobody"], 0)).toBe(false);
    s.close();
  });
});

describe("unread messages after a wake", () => {
  const session: NewSession = {
    session_id: "a",
    name: "tl:p1",
    role: "tl",
    card_id: null,
    project: "p1",
    machine: "hq",
    runtime: "fake",
    handle: "a",
    cwd: "/",
    status: "running",
    started_at: 1,
  };

  test("the first wake with a message is its time; a later wake does not move it", () => {
    const { s, clock } = open();
    s.insertSession(session);
    const m = tell(s);
    s.recordWake("a", [m]);
    clock.advance(900_000);
    s.recordWake("a", [m]);
    expect(s.unreadAfterWake(1_000).map((u) => [u.message.id, u.woken_at])).toEqual([[m, 1_000]]);
    expect(s.unreadAfterWake(999)).toEqual([]);
    s.close();
  });

  test("an acked message is not returned and needs no tell", () => {
    const { s } = open();
    s.insertSession(session);
    const m = tell(s);
    s.recordWake("a", [m]);
    s.ackMessages([m], ["tl:p1"]);
    expect(s.unreadAfterWake(5_000)).toEqual([]);
    expect(s.recordUnreadTell([m], "owner", "late")).toBe(false);
    s.close();
  });

  test("recordUnreadTell stores one tell for the messages and marks them; a repeat stores none", () => {
    const { s } = open();
    s.insertSession(session);
    const [a, b] = [tell(s), tell(s)];
    s.recordWake("a", [a, b]);
    expect(s.recordUnreadTell([a, b], "owner", "unread")).toBe(true);
    expect(s.recordUnreadTell([a, b], "owner", "unread")).toBe(false);
    expect(s.unreadAfterWake(5_000)).toEqual([]);
    expect(s.pendingMessages(["em"]).map((m) => m.text)).toEqual(["unread"]);
    s.close();
  });
});
