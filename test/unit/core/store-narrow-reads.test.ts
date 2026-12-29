import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import {
  EVENTS_WITH_KEY_SQL,
  type NewSession,
  SESSION_NAMED_IN_SQL,
  Store,
} from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

function open(): { store: Store; path: string } {
  const path = join(tempDir(), "devd.db");
  const res = Store.open(path, new FakeClock(5_000));
  if (!res.ok) throw new Error(res.error.kind);
  return { store: res.value, path };
}

function session(over: Partial<NewSession> = {}): NewSession {
  return {
    session_id: "11111111-1111-4111-8111-111111111111",
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: null,
    machine: "hq",
    runtime: "claude",
    handle: "devd-session-1",
    cwd: "/w/A-1",
    status: "running",
    started_at: 7_000,
    ...over,
  };
}

describe("narrow store reads", () => {
  test("pointers lists only the pointers of messages to the addresses, oldest first", () => {
    const { store } = open();
    const mine = store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: "eng:A-1",
      text: "a",
    });
    const byId = store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: "sid-1",
      text: "b",
    });
    const other = store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: "eng:B-1",
      text: "c",
    });
    const first = store.appendEvent("message.pointer-pushed", { message: mine });
    store.appendEvent("message.pointer-pushed", { message: other });
    store.appendEvent("message.pointer-pushed", { message: "not-a-number" });
    store.appendEvent("message.pointer-pushed", { message: byId });
    store.appendEvent("message.pointer-pushed", { message: mine });
    expect(first).toBeGreaterThan(0);
    expect(store.pointers(["eng:A-1", "sid-1"]).map((p) => p.message)).toEqual([mine, byId, mine]);
    expect(store.pointers(["nobody"])).toEqual([]);
    store.close();
  });

  test("eventsWithKey returns the events of one kind and key, oldest first", () => {
    const { store } = open();
    const a = store.appendEvent("tick.flag", { key: "k1", project: "p" });
    store.appendEvent("tick.flag", { key: "k2", project: "p" });
    store.appendEvent("tick.notice", { key: "k1" });
    const b = store.appendEvent("tick.flag", { key: "k1", project: "q" });
    store.appendEvent("tick.flag", { key: 1 });
    store.appendEvent("tick.flag", { key: [1, 2] });
    store.appendEvent("tick.flag", { key: { a: 1 } });
    const c = store.appendEvent("tick.flag", { key: "k1" });
    expect(store.eventsWithKey("tick.flag", "k1").map((e) => e.id)).toEqual([a, b, c]);
    expect(store.eventsWithKey("tick.flag", "1")).toEqual([]);
    expect(store.eventsWithKey("tick.flag", "[1,2]")).toEqual([]);
    expect(store.eventsWithKey("tick.flag", '{"a":1}')).toEqual([]);
    expect(store.eventsWithKey("tick.notice", "k2")).toEqual([]);
    const lone = store.appendEvent("tick.notice", { key: "\ud800" });
    const replaced = store.appendEvent("tick.notice", { key: "\ufffd" });
    expect(store.eventsWithKey("tick.notice", "\ud800").map((e) => e.id)).toEqual([lone]);
    expect(store.eventsWithKey("tick.notice", "\ufffd").map((e) => e.id)).toEqual([replaced]);
    store.close();
  });

  test("cardEventsOfKind keeps the card's events of the kinds, in cardEvents order", () => {
    const { store } = open();
    store.appendEvent("card.blocked", { card: "A-1" });
    store.appendEvent("card.handoff", { card: "B-1", commit: "c" });
    store.appendEvent("review.cap-raised", { card: "A-1" });
    store.appendEvent("card.handoff", { card: "A-1", commit: "c" });
    const kinds = ["card.blocked", "review.cap-raised"];
    expect(store.cardEventsOfKind("A-1", ...kinds)).toEqual(
      store.cardEvents("A-1").filter((e) => kinds.includes(e.kind)),
    );
    expect(store.cardEventsOfKind("A-1", "card.handoff").map((e) => e.data.commit)).toEqual(["c"]);
    store.close();
  });

  test("hasSessionNamedIn checks only rows of the name", () => {
    const { store } = open();
    store.insertSession(session({ status: "gone" }));
    expect(store.hasSessionNamedIn("eng:A-1", ["running", "waiting-in-hook"])).toBe(false);
    store.insertSession(
      session({ session_id: "22222222-2222-4222-8222-222222222222", status: "waiting-in-hook" }),
    );
    expect(store.hasSessionNamedIn("eng:A-1", ["running", "waiting-in-hook"])).toBe(true);
    expect(store.hasSessionNamedIn("eng:B-1", ["running", "waiting-in-hook"])).toBe(false);
    store.close();
  });

  test("the key lookup and the sender's asks use their indexes", () => {
    const { store, path } = open();
    store.close();
    const db = new Database(path, { readonly: true });
    const plan = (sql: string, ...args: (string | number)[]) =>
      db
        .query<{ detail: string }, (string | number)[]>(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...args)
        .map((r) => r.detail)
        .join("; ");
    expect(
      plan(EVENTS_WITH_KEY_SQL.replace("$kind", "?").replace("$key", "?"), "k", "x"),
    ).toContain("events_kind_key");
    expect(
      plan("SELECT id FROM messages WHERE type = 'ask' AND from_addr = ?", "eng:A-1"),
    ).toContain("messages_from");
    const session = plan(
      SESSION_NAMED_IN_SQL.replace("$name", "?").replace("$statuses", "?"),
      "eng:A-1",
      '["running"]',
    );
    expect(session).toContain("sessions_live_name");
    expect(session).not.toContain("SCAN sessions");
    db.close();
  });
});
