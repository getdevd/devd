/**
 * An ask closes when it is answered, settled, or its EM or TL sender session is gone, with the
 * first of those reasons that holds; an escalation copy meets each reason its parents meet. The
 * fresh reads see a reason as soon as it holds, before any close pass.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { MIGRATIONS, Store } from "../../../src/core/store.ts";
import { stoppedCards } from "../../../src/tick/tl-wake.ts";
import { knownState } from "../../../src/tick/triage-rules.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;

function world() {
  const path = join(tempDir(), "devd.db");
  const opened = Store.open(path, new FakeClock(NOW));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const db = new Database(path, { strict: true });
  let n = 0;
  const ask = (
    from: string,
    to: string,
    extra: { card_id?: string; escalated_from?: number } = {},
  ) =>
    store.addMessage({ kind: "session-ask", type: "ask", from, to, text: `ask ${++n}`, ...extra });
  // Raw insert: a reply from outside the conversation is one the store must still count.
  const insert = (type: "message" | "ask", from: string, to: string, replyTo?: number) =>
    Number(
      db
        .query(
          `INSERT INTO messages (type, from_addr, to_addr, text, reply_to, created_at)
           VALUES ($type, $from, $to, $text, $replyTo, $at)`,
        )
        .run({ type, from, to, text: `message ${++n}`, replyTo: replyTo ?? null, at: NOW })
        .lastInsertRowid,
    );
  const say = (from: string, to: string, replyTo?: number) => insert("message", from, to, replyTo);
  const session = (
    id: string,
    name: string,
    role: "em" | "tl" | "engineer",
    gone = false,
    card: string | null = null,
  ) => {
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: card,
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: `h-${id}`,
      cwd: "/r",
      status: "running",
      started_at: 1,
    });
    if (gone) store.recordSessionExit(id, null);
  };
  const settle = (id: number) => store.appendEvent("ask.settled", { message: id });
  const reason = (id: number): string | null => {
    const row = db.query("SELECT close_reason FROM messages WHERE id = $id").get({ id });
    return z.strictObject({ close_reason: z.string().nullable() }).parse(row).close_reason;
  };
  return { store, db, ask, say, insert, session, settle, reason };
}

type World = ReturnType<typeof world>;

/** Each case builds an ask that closes with `want` and a control ask that stays open. */
const closing: readonly [string, string, (w: World) => { ask: number; control: number }][] = [
  [
    "a reply_to message from an unrelated session",
    "answered",
    (w) => {
      const ask = w.ask("A", "B");
      const control = w.ask("A", "C");
      w.say("x", "A", ask);
      return { ask, control };
    },
  ],
  [
    "a later message from the recipient address",
    "answered",
    (w) => {
      const ask = w.ask("A", "B");
      const control = w.ask("A", "C");
      w.say("B", "A");
      return { ask, control };
    },
  ],
  [
    "a later message from auto:<recipient>",
    "answered",
    (w) => {
      const ask = w.ask("A", "B");
      const control = w.ask("A", "C");
      w.say("auto:B", "A");
      return { ask, control };
    },
  ],
  [
    "a later message from a session named em, for an ask to em",
    "answered",
    (w) => {
      w.session("em-1", "em", "em");
      const ask = w.ask("A", "em");
      const control = w.ask("A", "lead");
      w.say("em-1", "A");
      return { ask, control };
    },
  ],
  [
    "an ask with reply_to the ask",
    "answered",
    (w) => {
      const ask = w.ask("A", "B");
      const control = w.ask("A", "C");
      w.insert("ask", "x", "A", ask);
      return { ask, control };
    },
  ],
  [
    "a later message from a session named tl:p, for an ask to tl:p",
    "answered",
    (w) => {
      w.session("tl-1", "tl:p", "tl");
      const ask = w.ask("A", "tl:p");
      const control = w.ask("A", "tl:q");
      w.say("tl-1", "A");
      return { ask, control };
    },
  ],
  [
    "an ask.settled event",
    "settled",
    (w) => {
      const ask = w.ask("A", "B");
      const control = w.ask("A", "C");
      w.settle(ask);
      return { ask, control };
    },
  ],
  [
    "a gone TL session sender",
    "sender-gone",
    (w) => {
      w.session("tl-1", "tl:p", "tl", true);
      w.session("tl-2", "tl:q", "tl");
      return { ask: w.ask("tl-1", "em"), control: w.ask("tl-2", "em") };
    },
  ],
  [
    "a gone EM session sender",
    "sender-gone",
    (w) => {
      w.session("em-1", "em", "em", true);
      w.session("em-2", "em", "em");
      return { ask: w.ask("em-1", "lead"), control: w.ask("em-2", "lead") };
    },
  ],
];

/** Each case builds an ask that stays open. */
const staying: readonly [string, (w: World) => number][] = [
  [
    "a message from the recipient with a smaller id",
    (w) => {
      w.say("B", "A");
      return w.ask("A", "B");
    },
  ],
  [
    "a later message from the recipient to someone else",
    (w) => {
      const ask = w.ask("A", "B");
      w.say("B", "C");
      return ask;
    },
  ],
  [
    "a later message from an unrelated session with no reply_to",
    (w) => {
      const ask = w.ask("A", "B");
      w.say("x", "A");
      return ask;
    },
  ],
  [
    "a gone Engineer session id",
    (w) => {
      w.session("e-1", "eng:A-1", "engineer", true, "A-1");
      return w.ask("e-1", "tl:p");
    },
  ],
  [
    "eng:<card> whose only session is gone",
    (w) => {
      w.session("e-1", "eng:A-1", "engineer", true, "A-1");
      return w.ask("eng:A-1", "tl:p");
    },
  ],
  ["eng:<card> with no session rows", (w) => w.ask("eng:A-2", "tl:p")],
  [
    "a role sender em, with its session gone",
    (w) => {
      w.session("em-1", "em", "em", true);
      return w.ask("em", "lead");
    },
  ],
  ["an unknown address", (w) => w.ask("zz", "lead")],
];

describe("closeAsks", () => {
  for (const [name, want, build] of closing)
    test(`${name} closes the ask as ${want}`, () => {
      const w = world();
      const { ask, control } = build(w);
      expect(w.store.closeAsks()).toBe(1);
      expect(w.reason(ask)).toBe(want);
      expect(w.reason(control)).toBeNull();
    });

  for (const [name, build] of staying)
    test(`${name} leaves the ask open`, () => {
      const w = world();
      const ask = build(w);
      expect(w.store.closeAsks()).toBe(0);
      expect(w.reason(ask)).toBeNull();
    });

  test("a copy two levels below an ask by a gone TL session closes as sender-gone", () => {
    const w = world();
    w.session("tl-1", "tl:p", "tl");
    const p = w.ask("tl-1", "a1");
    const c1 = w.ask("a1", "a2", { escalated_from: p });
    const c2 = w.ask("a2", "em", { escalated_from: c1 });
    const control = w.ask("a2", "em", { escalated_from: w.ask("x", "a2") });
    expect(w.store.closeAsks()).toBe(0);
    expect(w.store.answerableAsks("em", 100)).toEqual([c2, control]);
    w.store.recordSessionExit("tl-1", null);
    // Fresh read: the copy is out at once, before any close pass.
    expect(w.store.answerableAsks("em", 100)).toEqual([control]);
    expect(w.store.closeAsks()).toBe(3);
    expect([p, c1, c2].map(w.reason)).toEqual(["sender-gone", "sender-gone", "sender-gone"]);
    expect(w.reason(control)).toBeNull();
  });

  test("a copy one level below a settled ask closes as settled", () => {
    const w = world();
    const s = w.ask("A", "tl:p");
    const c = w.ask("tl:p", "em", { escalated_from: s });
    const control = w.ask("tl:p", "em", { escalated_from: w.ask("B", "tl:p") });
    expect(w.store.answerableAsks("em", 100)).toEqual([c, control]);
    w.settle(s);
    expect(w.store.answerableAsks("em", 100)).toEqual([control]);
    w.store.closeAsks();
    expect([s, c, control].map(w.reason)).toEqual(["settled", "settled", null]);
  });

  test("the first reason that holds wins, and a second pass changes nothing", () => {
    const w = world();
    w.session("tl-1", "tl:p", "tl", true);
    const all = w.ask("tl-1", "B");
    w.settle(all);
    w.say("B", "tl-1");
    w.session("tl-2", "tl:q", "tl", true);
    const two = w.ask("tl-2", "C");
    w.settle(two);
    const plain = w.say("x", "y");
    expect(w.store.closeAsks()).toBe(2);
    expect([all, two].map(w.reason)).toEqual(["answered", "settled"]);
    // A later answer does not change a reason once set.
    w.say("C", "tl-2");
    expect(w.store.closeAsks()).toBe(0);
    expect([all, two].map(w.reason)).toEqual(["answered", "settled"]);
    const messages = w.db
      .query("SELECT COUNT(*) AS n FROM messages WHERE type = 'message' AND closed_at IS NOT NULL")
      .get();
    expect(z.strictObject({ n: z.number() }).parse(messages).n).toBe(0);
    expect(w.reason(plain)).toBeNull();
  });
});

describe("answer types", () => {
  test("the table refuses a message of any type but message or ask, so no other type answers", () => {
    const w = world();
    const ask = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "eng:MOX-1",
      to: "tl:devd",
      text: "?",
    });
    for (const type of ["note", "nudge", "tell"])
      expect(() =>
        w.db.run(
          `INSERT INTO messages (type, from_addr, to_addr, text, reply_to, created_at)
           VALUES ('${type}', 'tl:devd', 'eng:MOX-1', 'x', ${ask}, 1)`,
        ),
      ).toThrow(/CHECK constraint failed/);
    w.store.closeAsks();
    expect(w.reason(ask)).toBeNull();
  });
});

describe("fresh reads", () => {
  test("an answer after the last close pass is seen at once by the reads and their consumers", () => {
    const w = world();
    w.session("em-1", "em", "em");
    w.session("e-1", "eng:A-1", "engineer", false, "A-1");
    const ask = w.ask("e-1", "em", { card_id: "A-1" });
    // An acked message to the Engineer after the ask: it did not speak last.
    const note = w.say("x", "e-1");
    w.store.ackMessages([note], ["e-1"]);
    w.store.closeAsks();
    const row = w.store.getSession("e-1");
    if (row === null) throw new Error("no session");
    expect(w.store.unansweredAsksFrom(["e-1", "eng:A-1"]).map((a) => a.id)).toEqual([ask]);
    expect(w.store.cardsWithOpenAsk()).toEqual(new Set(["A-1"]));
    expect(knownState(w.store, row)).toBe(true);
    w.store.recordSessionExit("e-1", null);
    expect(stoppedCards({ store: w.store }, ["A-1"])).toEqual([]);

    const answer = w.say("em-1", "e-1");
    w.store.ackMessages([answer], ["e-1"]);
    expect(w.store.unansweredAsksFrom(["e-1", "eng:A-1"])).toEqual([]);
    expect(w.store.openAsksFrom(["e-1", "eng:A-1"])).toEqual([]);
    expect(w.store.cardsWithOpenAsk()).toEqual(new Set());
    expect(w.store.pendingMessages(["e-1", "eng:A-1"])).toEqual([]);
    expect(w.store.spokeLast(["e-1", "eng:A-1"])).toBe(false);
    expect(knownState(w.store, row)).toBe(false);
    expect(stoppedCards({ store: w.store }, ["A-1"]).map((s) => s.card)).toEqual(["A-1"]);
  });

  test("an Engineer's ask and its two copies: only the Engineer has an open ask", () => {
    const w = world();
    w.session("em-1", "em", "em");
    w.session("tl-1", "tl:p", "tl");
    w.session("e-1", "eng:A-1", "engineer", false, "A-1");
    const ask = w.ask("e-1", "tl:p");
    const c1 = w.ask("tl:p", "em", { escalated_from: ask });
    w.ask("em", "lead", { escalated_from: c1 });
    expect(w.store.unansweredAsksFrom(["e-1", "eng:A-1"]).map((a) => a.id)).toEqual([ask]);
    expect(w.store.unansweredAsksFrom(["em", "em-1"])).toEqual([]);
    expect(w.store.unansweredAsksFrom(["tl:p", "tl-1"])).toEqual([]);
  });

  test("cardsWithOpenAsk keeps its recipient filter", () => {
    const w = world();
    w.ask("A", "tl:p", { card_id: "A-1" });
    w.ask("A", "owner", { card_id: "A-2" });
    w.ask("A", "em", { card_id: "A-3" });
    expect(w.store.cardsWithOpenAsk()).toEqual(new Set(["A-2", "A-3"]));
  });

  const freshCases: readonly [string, (w: World, a: number) => void][] = [
    ["a reply_to answer from an unrelated session", (w: World, a: number) => w.say("x", "A", a)],
    [
      "a message from a session named em",
      (w: World) => {
        w.session("em-1", "em", "em");
        w.say("em-1", "A");
      },
    ],
    ["an ask.settled event", (w: World, a: number) => w.settle(a)],
  ];
  for (const [name, make] of freshCases)
    test(`the answer batch leaves out an ask with ${name} at once`, () => {
      const w = world();
      const ask = w.ask("A", "em");
      const control = w.ask("B", "em");
      w.store.closeAsks();
      make(w, ask);
      expect(w.store.answerableAsks("em", 100)).toEqual([control]);
      expect(w.store.claimAnswerBatch("em", [ask, control], "2027-01-15", 5)).toEqual([control]);
    });

  test("the answer batch leaves out an ask whose TL sender session is gone at once", () => {
    const w = world();
    w.session("tl-1", "tl:p", "tl");
    w.ask("tl-1", "em");
    const control = w.ask("B", "em");
    w.store.closeAsks();
    w.store.recordSessionExit("tl-1", null);
    expect(w.store.answerableAsks("em", 100)).toEqual([control]);
  });

  test("the answer batch leaves out a closed ask", () => {
    const w = world();
    const ask = w.ask("A", "em");
    const control = w.ask("B", "em");
    w.settle(ask);
    w.store.closeAsks();
    expect(w.store.answerableAsks("em", 100)).toEqual([control]);
  });
});

describe("migration", () => {
  test("adds the columns and indexes", () => {
    const w = world();
    const cols = z
      .array(z.object({ name: z.string() }))
      .parse(w.db.query("PRAGMA table_info(messages)").all())
      .map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(["closed_at", "close_reason", "escalated_from"]));
    const sql = (name: string) =>
      z
        .strictObject({ sql: z.string() })
        .parse(
          w.db
            .query("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = $n")
            .get({ n: name }),
        )
        .sql.replace(/\s+/g, " ");
    expect(sql("messages_open_asks")).toBe(
      "CREATE INDEX messages_open_asks ON messages (from_addr) WHERE type = 'ask' AND closed_at IS NULL",
    );
    expect(sql("sessions_name")).toBe("CREATE INDEX sessions_name ON sessions (name)");
  });

  test("fills escalated_from from ask.escalated events and deletes no message", () => {
    const path = join(tempDir(), "devd.db");
    const first = Store.open(path, new FakeClock(NOW));
    if (!first.ok) throw new Error(first.error.kind);
    first.value.close();
    const db = new Database(path, { strict: true });
    db.run("DROP INDEX messages_open_asks");
    db.run("DROP TRIGGER messages_close_reason_insert");
    db.run("DROP TRIGGER messages_close_reason_update");
    for (const c of ["closed_at", "close_reason", "escalated_from"])
      db.run(`ALTER TABLE messages DROP COLUMN ${c}`);
    const put = (type: string, from: string, to: string) =>
      Number(
        db
          .query(
            `INSERT INTO messages (type, from_addr, to_addr, text, created_at)
             VALUES ($type, $from, $to, 'x', 1)`,
          )
          .run({ type, from, to }).lastInsertRowid,
      );
    const event = (data: unknown) =>
      db
        .query("INSERT INTO events (kind, data, at) VALUES ('ask.escalated', $data, 1)")
        .run({ data: typeof data === "string" ? data : JSON.stringify(data) });
    const ask = put("ask", "eng:A-1", "tl:p");
    const c1 = put("ask", "tl:p", "em");
    const c2 = put("ask", "em", "lead");
    const plain = put("message", "x", "y");
    const other = put("ask", "A", "B");
    event({ message: ask, ask: c1 });
    event({ message: c1, ask: c2 });
    event({ message: "not-an-id", ask: other });
    event("not json");
    const legacyHolds = MIGRATIONS.find((migration) => migration.version === 51);
    if (!legacyHolds) throw new Error("missing schema 51 migration");
    db.run(legacyHolds.sql);
    db.run(
      "ALTER TABLE sessions DROP COLUMN repo_key; ALTER TABLE sessions DROP COLUMN clone_root; ALTER TABLE worktrees DROP COLUMN clone_root; ALTER TABLE worktrees DROP COLUMN retained",
    );
    db.run("PRAGMA user_version = 76");
    db.close();
    const opened = Store.open(path, new FakeClock(NOW));
    if (!opened.ok) throw new Error(opened.error.kind);
    const after = new Database(path, { strict: true });
    const rows = z
      .array(z.strictObject({ id: z.number(), escalated_from: z.number().nullable() }))
      .parse(after.query("SELECT id, escalated_from FROM messages ORDER BY id").all());
    expect(rows).toEqual([
      { id: ask, escalated_from: null },
      { id: c1, escalated_from: ask },
      { id: c2, escalated_from: c1 },
      { id: plain, escalated_from: null },
      { id: other, escalated_from: null },
    ]);
  });
});
