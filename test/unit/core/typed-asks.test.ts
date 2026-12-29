import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import * as messages from "../../../src/cli/messages.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { tempDir } from "../../helpers/tmp.ts";

const EM = "55555555-5555-4555-8555-555555555555";
const EM2 = "66666666-6666-4666-8666-666666666666";
const HOUR = 3_600_000;
const START = 1_000_000;
const COLUMNS = [
  "ask_kind",
  "default_text",
  "deadline_at",
  "applied_at",
  "idempotency_key",
  "owner",
];

function rig() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      machines: { hq: { slots: 4 } },
      projects: { P: { repo: "/p" } },
    }),
  );
  const dbPath = join(home, ".devd", "devd.db");
  const clock = new FakeClock(START);
  const open = () => {
    const s = Store.open(dbPath, clock);
    if (!s.ok) throw new Error(s.error.kind);
    return s.value;
  };
  const first = open();
  const seats: [string, string][] = [
    [EM, "em"],
    [EM2, "em2"],
  ];
  for (const [id, name] of seats)
    first.insertSession({
      session_id: id,
      name,
      role: "em",
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
  first.close();

  async function ask(session: string, args: string[]) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: session },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: () => {
        throw new Error("no tracker");
      },
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("no runner");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("no code host");
      },
      readStdin: async () => "",
    };
    const code = await messages.askCommandWith(async () => {})(args, deps);
    return { code, out, err };
  }
  return { ask, open, clock, dbPath };
}

const OWNER_ASK = ["owner", "BLOCKED q", "--class", "owner-decision"];
const asks = (s: Store) => s.messagesOf(["owner"]).filter((m) => m.type === "ask");

describe("a typed ask row", () => {
  test("devd ask owner stores the kind, default, deadline and owner, and no side row", async () => {
    const r = rig();
    const res = await r.ask(EM, [...OWNER_ASK, "--default", "park it", "--timeout", "2"]);
    expect(res.code).toBe(0);
    const s = r.open();
    const [row, ...rest] = asks(s);
    expect(rest).toEqual([]);
    expect(row).toMatchObject({
      ask_kind: "owner-decision",
      default_text: "park it",
      deadline_at: START + 2 * HOUR,
      owner: "owner",
    });
    expect(row?.applied_at ?? null).toBeNull();
    s.close();
    const raw = new Database(r.dbPath);
    expect(raw.query("SELECT count(*) AS n FROM owner_ask_defaults").get()).toEqual({ n: 0 });
    raw.close();
  });

  test("an unknown --kind exits non-zero and stores no row; so does addMessage", async () => {
    const r = rig();
    const res = await r.ask(EM, [...OWNER_ASK, "--default", "x", "--kind", "nope"]);
    expect(res.code).not.toBe(0);
    const s = r.open();
    expect(asks(s)).toEqual([]);
    expect(() =>
      s.addMessage({
        kind: "session-ask",
        type: "ask",
        from: EM,
        to: "em2",
        text: "q",
        ask_kind: "nope",
      }),
    ).toThrow();
    expect(s.messagesOf([EM, "em2"])).toEqual([]);
    s.close();
  });

  test("the same key from one sender stores one row and prints one id; another sender stores its own", async () => {
    const r = rig();
    const a = await r.ask(EM, [...OWNER_ASK, "--default", "x", "--key", "k1"]);
    const b = await r.ask(EM, [...OWNER_ASK, "--default", "x", "--key", "k1"]);
    expect(a.code).toBe(0);
    expect(b.code).toBe(0);
    const s = r.open();
    expect(asks(s).length).toBe(1);
    const id = String(asks(s)[0]?.id);
    expect(a.out).toContain(id);
    expect(b.out).toContain(id);
    const c = await r.ask(EM2, [...OWNER_ASK, "--default", "x", "--key", "k1"]);
    expect(c.code).toBe(0);
    expect(asks(s).length).toBe(2);
    s.close();
  });
});

describe("resolveOwnerAsksByDefault", () => {
  test("sends the default once and sets applied_at; a reply sends nothing and reads answered", async () => {
    const r = rig();
    const s = r.open();
    const base = { to: "owner", class: "owner-decision" };
    // `due` is from another sender: the owner's reply to EM below must not answer it.
    const due = s.addMessage({
      kind: "session-ask",
      ...base,
      type: "ask",
      from: EM2,
      text: "a",
      ask_kind: "owner-decision",
      owner_default: { text: "go", timeout_ms: HOUR },
    });
    const replied = s.addMessage({
      kind: "session-ask",
      ...base,
      type: "ask",
      from: EM,
      text: "b",
      ask_kind: "owner-decision",
      owner_default: { text: "stop", timeout_ms: HOUR },
    });
    s.addMessage({
      kind: "session-answer",
      type: "message",
      from: "owner",
      to: EM,
      text: "no",
      reply_to: replied,
    });
    // Another ask of the same sender, and no reply to it: the reply above does not answer it.
    const other = s.addMessage({
      kind: "session-ask",
      ...base,
      type: "ask",
      from: EM,
      text: "c",
      ask_kind: "owner-decision",
      owner_default: { text: "wait", timeout_ms: HOUR },
    });
    expect(s.resolveOwnerAsksByDefault()).toEqual([]);
    r.clock.advance(HOUR);
    expect(s.resolveOwnerAsksByDefault()).toEqual([due, other]);
    expect(s.resolveOwnerAsksByDefault()).toEqual([]);
    const sent = s.messagesOf([EM2]).filter((m) => m.text.includes("Default taken"));
    expect(sent.length).toBe(1);
    expect(sent[0]?.text).toContain("go");
    expect(s.getMessage(due)?.applied_at).toBe(START + HOUR);
    expect(s.getMessage(replied)?.applied_at ?? null).toBeNull();
    expect(s.getMessage(replied)?.closed_at ?? null).not.toBeNull();
    s.close();
  });
});

describe("migration 122", () => {
  test("copies each owner default into its message; a second open changes nothing", () => {
    const r = rig();
    r.open().close();
    const raw = new Database(r.dbPath);
    raw.run("DROP INDEX IF EXISTS messages_ask_key");
    const present = raw
      .query<{ name: string }, []>("PRAGMA table_info(messages)")
      .all()
      .map((c) => c.name);
    for (const c of COLUMNS)
      if (present.includes(c)) raw.run(`ALTER TABLE messages DROP COLUMN ${c}`);
    const ins = raw.query(
      `INSERT INTO messages (type, from_addr, to_addr, text, reply_to, created_at, message_kind)
       VALUES ('ask', ?, 'owner', ?, NULL, 5, NULL) RETURNING id`,
    );
    const askId = (t: string) => z_id(ins.get(EM, t));
    const i = askId("i");
    const ii = askId("ii");
    const iii = askId("iii");
    const iv = askId("iv");
    raw.run(
      `INSERT INTO messages (type, from_addr, to_addr, text, reply_to, created_at, message_kind)
       VALUES ('message', 'owner', ?, 'default', ?, 6, 'owner-ask-default')`,
      [EM, i],
    );
    raw.run(
      `INSERT INTO messages (type, from_addr, to_addr, text, reply_to, created_at)
       VALUES ('message', 'owner', ?, 'ok', ?, 6)`,
      [EM, ii],
    );
    const def = raw.query(
      "INSERT INTO owner_ask_defaults (message_id, default_text, deadline_at, resolved_at) VALUES (?, ?, ?, ?)",
    );
    def.run(i, "d-i", 111, 222);
    def.run(ii, "d-ii", 333, 444);
    def.run(iii, "d-iii", 555, null);
    raw.run(`PRAGMA user_version = 121`);
    const before = {
      messages: count(raw, "messages"),
      events: count(raw, "events"),
    };
    raw.close();

    const check = () => {
      const s = r.open();
      const get = (id: number) => s.getMessage(id);
      expect(get(i)).toMatchObject({
        ask_kind: "owner-decision",
        owner: "owner",
        default_text: "d-i",
        deadline_at: 111,
        applied_at: 222,
      });
      expect(get(ii)).toMatchObject({ default_text: "d-ii", deadline_at: 333 });
      expect(get(ii)?.applied_at ?? null).toBeNull();
      expect(get(iii)).toMatchObject({ default_text: "d-iii", deadline_at: 555, owner: "owner" });
      expect(get(iii)?.applied_at ?? null).toBeNull();
      expect(get(iv)).toMatchObject({});
      const row = s.getMessage(iv);
      expect([
        row?.ask_kind ?? null,
        row?.default_text ?? null,
        row?.deadline_at ?? null,
        row?.applied_at ?? null,
        row?.idempotency_key ?? null,
        row?.owner ?? null,
      ]).toEqual([null, null, null, null, null, null]);
      s.close();
      const after = new Database(r.dbPath);
      const cols = after
        .query<{ name: string }, []>("PRAGMA table_info(messages)")
        .all()
        .map((c) => c.name);
      for (const c of COLUMNS) expect(cols).toContain(c);
      expect(count(after, "messages")).toBe(before.messages);
      expect(count(after, "events")).toBe(before.events);
      const snapshot = JSON.stringify(after.query("SELECT * FROM messages ORDER BY id").all());
      after.close();
      return snapshot;
    };
    const once = check();
    expect(check()).toBe(once);
  });
});

function count(db: Database, table: string): number {
  const row = db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get();
  return row?.n ?? -1;
}

function z_id(row: unknown): number {
  if (typeof row === "object" && row !== null && "id" in row && typeof row.id === "number")
    return row.id;
  throw new Error("no id");
}
