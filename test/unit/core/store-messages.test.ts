import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MIGRATIONS, type NewSession, Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

function openOrThrow(path: string): Store {
  const res = Store.open(path, new FakeClock(5_000));
  if (!res.ok) throw new Error(res.error.kind);
  return res.value;
}

const session: NewSession = {
  session_id: "11111111-1111-4111-8111-111111111111",
  name: "eng:A-1",
  role: "engineer",
  card_id: "A-1",
  project: null,
  machine: "hq",
  runtime: "claude",
  handle: "h1",
  cwd: "/w/A-1",
  status: "running",
  started_at: 7_000,
};

describe("messages table", () => {
  test("a version 9 database with sessions and cards moves to the messages schema and keeps every row", () => {
    const path = join(tempDir(), "devd.db");
    const db = new Database(path, { create: true, strict: true });
    db.run("PRAGMA synchronous = OFF");
    for (const m of MIGRATIONS.filter((m) => m.version <= 9)) db.run(m.sql);
    db.run("PRAGMA user_version = 9");
    db.query(
      `INSERT INTO sessions (session_id, name, role, card_id, project, machine, runtime, handle,
        cwd, status, started_at)
       VALUES ($session_id, $name, $role, $card_id, $project, $machine, $runtime, $handle,
        $cwd, $status, $started_at)`,
    ).run(session);
    db.run("INSERT INTO cards (card_id, repo) VALUES ('A-1', 'o/r'), ('A-2', 'o/r')");
    db.close();

    const store = openOrThrow(path);
    expect(store.schemaVersion()).toBe(MIGRATIONS.length);
    expect(MIGRATIONS.length).toBeGreaterThanOrEqual(10);
    expect(store.listSessions().map((s) => s.session_id)).toEqual([session.session_id]);
    expect(store.listCards().map((c) => String(c.card_id))).toEqual(["A-1", "A-2"]);
    expect(store.pendingMessages(["owner"])).toEqual([]);
    store.close();
  });

  test("message reply lookup uses the recipient, sender and id index after migration", () => {
    const path = join(tempDir(), "devd.db");
    const store = openOrThrow(path);
    store.close();
    const db = new Database(path, { readonly: true });
    const plan = db
      .query(`EXPLAIN QUERY PLAN SELECT 1 FROM messages
      WHERE to_addr = ? AND from_addr = ? AND id > ? LIMIT 1`)
      .all("em", "tl:p", 1);
    expect(JSON.stringify(plan)).toContain("messages_reply_search");
    db.close();
  });

  test("message ids are never reused, even after the newest row is deleted", () => {
    const path = join(tempDir(), "devd.db");
    const store = openOrThrow(path);
    const a = store.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: "em",
      text: "a",
    });
    const b = store.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: "em",
      text: "b",
    });
    store.close();
    const db = new Database(path, { strict: true });
    db.run(`DELETE FROM messages WHERE id = ${b}`);
    db.close();
    const again = openOrThrow(path);
    const c = again.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: "em",
      text: "c",
    });
    expect(c).toBeGreaterThan(b);
    expect(a).toBeLessThan(b);
    again.close();
  });

  test("a second answer is stored; an answer to a tell and an unknown id change nothing", () => {
    const store = openOrThrow(join(tempDir(), "devd.db"));
    const ask = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "s1",
      to: "owner",
      text: "q",
    });
    const tell = store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "s1",
      to: "owner",
      text: "t",
    });

    const first = store.answerMessage(ask, "owner", "yes");
    expect(first.ok).toBe(true);
    const second = store.answerMessage(ask, "owner", "no");
    expect(second.ok).toBe(true);
    expect(store.messagesOf(["owner"]).filter((m) => m.reply_to === ask)).toHaveLength(2);
    const before = store.messagesOf(["owner"]);
    expect(store.answerMessage(tell, "owner", "x")).toMatchObject({
      ok: false,
      error: { kind: "not-an-ask" },
    });
    expect(store.answerMessage(999, "owner", "x")).toMatchObject({
      ok: false,
      error: { kind: "unknown" },
    });
    expect(store.messagesOf(["owner"])).toEqual(before);

    const answer = store.messagesOf(["owner"]).find((m) => m.reply_to !== null);
    expect(answer).toMatchObject({
      from_addr: "owner",
      to_addr: "s1",
      text: "yes",
      reply_to: ask,
    });
    store.close();
  });

  test("ack is all or none, only for owned addresses, and a second ack keeps the first time", () => {
    const clock = new FakeClock(5_000);
    const res = Store.open(join(tempDir(), "devd.db"), clock);
    if (!res.ok) throw new Error(res.error.kind);
    const store = res.value;
    const mine = store.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: "eng:A-1",
      text: "m",
    });
    const other = store.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: "eng:B-2",
      text: "o",
    });

    expect(store.ackMessages([mine, other], ["s1", "eng:A-1"])).toEqual({
      ok: false,
      error: { kind: "not-yours", id: other },
    });
    expect(store.getMessage(mine)?.acked_at).toBeNull();
    expect(store.ackMessages([mine, 999], ["eng:A-1"]).ok).toBe(false);

    expect(store.ackMessages([mine], ["eng:A-1"]).ok).toBe(true);
    expect(store.getMessage(mine)?.acked_at).toBe(5_000);
    clock.advance(1_000);
    expect(store.ackMessages([mine], ["eng:A-1"]).ok).toBe(true);
    expect(store.getMessage(mine)?.acked_at).toBe(5_000);
    expect(store.pendingMessages(["eng:A-1"])).toEqual([]);
    expect(store.pendingMessages(["eng:B-2"]).map((m) => m.id)).toEqual([other]);
    store.close();
  });
});
