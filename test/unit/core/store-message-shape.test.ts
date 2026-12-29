import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { MIGRATIONS, Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const DAY = 24 * 60 * 60 * 1000;

function open(path: string, clock = new FakeClock(5_000)): Store {
  const res = Store.open(path, clock);
  if (!res.ok) throw new Error(res.error.kind);
  return res.value;
}

/** A store file at schema version 36 with the rows `seed` inserts. */
function oldStore(seed: (db: Database) => void): string {
  const path = join(tempDir(), "devd.db");
  const db = new Database(path, { create: true, strict: true });
  db.run("PRAGMA synchronous = OFF");
  for (const m of MIGRATIONS.filter((m) => m.version <= 36)) db.run(m.sql);
  db.run("PRAGMA user_version = 36");
  seed(db);
  db.close();
  return path;
}

const INSERT_OLD =
  "INSERT INTO messages (id, kind, from_addr, to_addr, text, in_reply_to, created_at, acked_at) VALUES ";

function seedThree(db: Database): void {
  db.run(`${INSERT_OLD} (1, 'tell', 'owner', 'em', 'hello', NULL, 100, NULL),
    (2, 'ask', 'tl:p', 'owner', 'may I?', NULL, 200, 250),
    (3, 'answer', 'owner', 'tl:p', 'yes', 2, 300, NULL)`);
}

describe("messages migration to type and reply_to", () => {
  test("rows keep their values and get the new shape", () => {
    const path = oldStore(seedThree);
    const store = open(path);
    const rows = [1, 2, 3].map((id) => store.getMessage(id));
    expect(rows.map((r) => [r?.id, r?.from_addr, r?.to_addr, r?.text])).toEqual([
      [1, "owner", "em", "hello"],
      [2, "tl:p", "owner", "may I?"],
      [3, "owner", "tl:p", "yes"],
    ]);
    expect(rows.map((r) => [r?.created_at, r?.acked_at])).toEqual([
      [100, null],
      [200, 250],
      [300, null],
    ]);
    expect(rows.map((r) => r?.type)).toEqual(["message", "ask", "message"]);
    expect(rows.map((r) => r?.reply_to)).toEqual([null, null, 2]);
    store.close();

    const db = new Database(path, { strict: true });
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    const indexes = z
      .array(z.strictObject({ name: z.string(), unique: z.number() }).loose())
      .parse(db.query("PRAGMA index_list(messages)").all());
    expect(indexes.map((i) => i.name)).toContain("messages_to");
    expect(indexes.map((i) => i.name)).not.toContain("messages_one_answer");
    // The one unique index is the typed-ask key (decision D1 of the typed asks card).
    expect(indexes.filter((i) => i.unique === 1 && i.name !== "messages_ask_key")).toEqual([]);
    const cols = z
      .array(z.object({ name: z.string() }))
      .parse(db.query("PRAGMA table_info(messages)").all())
      .map((c) => c.name);
    expect(cols).not.toContain("kind");
    expect(cols).not.toContain("in_reply_to");
    expect(() =>
      db.run(
        "INSERT INTO messages (type, from_addr, to_addr, text, created_at) VALUES ('tell','a','b','c',1)",
      ),
    ).toThrow();
    db.close();
  });

  test("an id is not reused after the highest id was deleted", () => {
    const path = oldStore((db) => {
      seedThree(db);
      db.run("DELETE FROM messages WHERE id = 3");
    });
    const store = open(path);
    expect(
      store.addMessage({ kind: "session-tell", type: "message", from: "a", to: "b", text: "x" }),
    ).toBeGreaterThan(3);
    store.close();
  });

  test("an answer whose in_reply_to is not below its id becomes a top-level message", () => {
    const path = oldStore((db) => {
      db.run(`${INSERT_OLD} (1, 'tell', 'owner', 'em', 'a', NULL, 1, NULL),
        (2, 'ask', 'tl:p', 'owner', 'q', NULL, 2, NULL),
        (3, 'answer', 'owner', 'tl:p', 'self', 3, 3, NULL),
        (4, 'answer', 'owner', 'tl:p', 'later', 5, 4, NULL),
        (5, 'ask', 'tl:p', 'owner', 'q2', NULL, 5, NULL),
        (6, 'answer', 'owner', 'tl:p', 'ok', 2, 6, NULL)`);
    });
    const store = open(path);
    for (const id of [3, 4]) {
      const r = store.getMessage(id);
      expect([r?.type, r?.reply_to]).toEqual(["message", null]);
    }
    expect(store.getMessage(6)?.reply_to).toBe(2);
    store.close();
    const db = new Database(path, { strict: true });
    expect(
      db.query("SELECT id FROM messages WHERE reply_to IS NOT NULL AND reply_to >= id").all(),
    ).toEqual([]);
    db.close();
  });
});

describe("message shape in the store", () => {
  test("addMessage stores the type for a tell and an ask", () => {
    const store = open(join(tempDir(), "d.db"));
    const t = store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "a",
      to: "b",
      text: "t",
    });
    const q = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "a",
      to: "b",
      text: "q",
    });
    const tr = store.getMessage(t);
    expect([tr?.type, tr?.reply_to]).toEqual(["message", null]);
    const qr = store.getMessage(q);
    expect([qr?.type, qr?.reply_to]).toEqual(["ask", null]);
    store.close();
  });

  test("answerMessage stores a reply and stores a second, refuses an unknown id and a non-ask", () => {
    const store = open(join(tempDir(), "d.db"));
    const tell = store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "a",
      to: "b",
      text: "t",
    });
    const ask = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:p",
      to: "owner",
      text: "q",
    });
    const res = store.answerMessage(ask, "owner", "yes");
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error("not ok");
    const row = store.getMessage(res.value);
    const pending = store.pendingMessages(["tl:p"]).find((m) => m.id === res.value);
    for (const r of [row, pending]) {
      expect([r?.type, r?.to_addr, r?.reply_to]).toEqual(["message", "tl:p", ask]);
    }
    expect(store.answerMessage(ask, "owner", "no").ok).toBe(true);
    const before = store.maxMessageId();
    expect(store.answerMessage(999, "owner", "x")).toMatchObject({ error: { kind: "unknown" } });
    expect(store.answerMessage(tell, "owner", "x")).toMatchObject({
      error: { kind: "not-an-ask" },
    });
    expect(store.maxMessageId()).toBe(before);
    store.close();
  });

  test("expiry applies to top-level messages only", () => {
    const clock = new FakeClock(1_000);
    const store = open(join(tempDir(), "d.db"), clock);
    const old = store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "a",
      to: "b",
      text: "old",
    });
    const oldAsk = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "b",
      to: "a",
      text: "oldq",
    });
    const oldReply = store.answerMessage(oldAsk, "a", "reply");
    const openAsk = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "b",
      to: "a",
      text: "openq",
    });
    const ask1 = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "x",
      to: "poll-target",
      text: "q1",
    });
    const ask2 = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "x",
      to: "poll-target",
      text: "q2",
    });
    clock.advance(DAY + 1);
    const ids = () => store.pendingMessages(["a", "b", "x", "t"]).map((m) => m.id);
    expect(ids()).not.toContain(old);
    expect(ids()).toContain(openAsk);
    expect(ids()).not.toContain(oldAsk);
    if (!oldReply.ok) throw new Error("not ok");
    expect(ids()).toContain(oldReply.value);

    const first = store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "poll",
      to: "t",
      text: "same",
    });
    const second = store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "poll",
      to: "t",
      text: "same",
    });
    const other = store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "poll",
      to: "t",
      text: "diff",
    });
    const elsewhere = store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "poll",
      to: "b",
      text: "same",
    });
    expect(ids()).not.toContain(first);
    expect([second, other, elsewhere].every((id) => ids().includes(id))).toBe(true);

    // Replies from poll with the same text to the same address both stay.
    const r1 = store.answerMessage(ask1, "poll", "same");
    const r2 = store.answerMessage(ask2, "poll", "same");
    if (!r1.ok || !r2.ok) throw new Error("not ok");
    expect(ids()).toContain(r1.value);
    expect(ids()).toContain(r2.value);
    store.close();
  });

  test("a poll reply and a top-level poll message with the same text both stay, in either order", () => {
    for (const replyFirst of [true, false]) {
      const store = open(join(tempDir(), "d.db"));
      const ask = store.addMessage({
        kind: "session-ask",
        type: "ask",
        from: "x",
        to: "owner",
        text: "q",
      });
      let reply = 0;
      let top = 0;
      const doReply = () => {
        const r = store.answerMessage(ask, "poll", "same");
        if (!r.ok) throw new Error("not ok");
        reply = r.value;
      };
      const doTop = () => {
        top = store.addMessage({
          kind: "session-tell",
          type: "message",
          from: "poll",
          to: "x",
          text: "same",
        });
      };
      if (replyFirst) {
        doReply();
        doTop();
      } else {
        doTop();
        doReply();
      }
      const ids = store.pendingMessages(["x"]).map((m) => m.id);
      expect(ids).toContain(reply);
      expect(ids).toContain(top);
      store.close();
    }
  });

  test("ownerMessagesAfter returns unacked asks and messages to owner above the id", () => {
    const store = open(join(tempDir(), "d.db"));
    const skipped = store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "a",
      to: "owner",
      text: "low",
    });
    const tell = store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "a",
      to: "owner",
      text: "t",
    });
    const ask = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "a",
      to: "owner",
      text: "q",
    });
    const acked = store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "a",
      to: "owner",
      text: "acked",
    });
    store.addMessage({ kind: "session-tell", type: "message", from: "a", to: "em", text: "other" });
    const mine = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "owner",
      to: "tl:p",
      text: "mq",
    });
    store.ackMessages([acked], ["owner"]);
    const reply = store.answerMessage(mine, "tl:p", "r");
    expect(reply.ok).toBe(true);
    // A reply to the owner: the owner asked, a session answered.
    const out = store.ownerMessagesAfter(skipped);
    expect(out.map((m) => m.id)).toEqual([tell, ask, reply.ok ? reply.value : 0]);
    const last = out[2];
    expect(last?.reply_to).toBe(mine);
    store.close();
  });
});
