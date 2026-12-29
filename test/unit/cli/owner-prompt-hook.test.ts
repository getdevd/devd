import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { hookCommand } from "../../../src/cli/hook.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { promptSha } from "../../../src/sessions/first-prompt.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const TL = "66666666-6666-4666-8666-666666666666";
const EM = "77777777-7777-4777-8777-777777777777";
const ENG = "88888888-8888-4888-8888-888888888888";
const OTHER = "99999999-9999-4999-8999-999999999999";

type Role = "tl" | "em" | "engineer";

function setup() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const dbPath = join(home, ".devd", "devd.db");
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(dbPath, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const add = (id: string, name: string, role: Role, card: string | null) =>
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: card,
      project: "P",
      machine: "hq",
      runtime: "claude",
      handle: `h-${id}`,
      cwd: "/w",
      status: "running",
      started_at: 1,
      secret_hash: hashSessionSecret("s"),
    });
  add(TL, "tl:P", "tl", null);
  add(EM, "em", "em", null);
  add(ENG, "eng:A-1", "engineer", "A-1");
  add(OTHER, "tl:Q", "tl", null);
  const sql = <T extends z.ZodType>(q: string, schema: T): z.infer<T>[] => {
    const db = new Database(dbPath, { strict: true });
    try {
      return z.array(schema).parse(db.query(q).all());
    } finally {
      db.close();
    }
  };
  const run = async (id: string, role: Role, stdin: string, hookSession = id) => {
    store.close();
    let out = "";
    const deps: CliDeps = {
      clock,
      env: {
        HOME: home,
        DEVD_SESSION_ID: id,
        DEVD_SESSION_SECRET: "s",
        DEVD_ROLE: role,
        DEVD_PROJECT: "P",
      },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: () => {},
      which: () => null,
      tracker: fakeFactory({}).factory,
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("no session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("no ship");
      },
      readStdin: async () => stdin,
    };
    void hookSession;
    const code = await hookCommand(["UserPromptSubmit"], deps);
    const reopened = Store.open(dbPath, clock);
    if (!reopened.ok) throw new Error("reopen");
    Object.assign(handle, { store: reopened.value });
    return { code, out, deps };
  };
  const handle = { store };
  return { home, dbPath, clock, handle, sql, run };
}

const typed = (id: string, prompt?: unknown) =>
  JSON.stringify({
    session_id: id,
    transcript_path: "/t.jsonl",
    cwd: "/w",
    permission_mode: "default",
    hook_event_name: "UserPromptSubmit",
    ...(prompt === undefined ? {} : { prompt }),
  });

const ON = () => ({ capture: true, retention_days: 90 });

const Row = z.looseObject({
  text: z.string(),
  role: z.string(),
  context_kind: z.string(),
  context_ref: z.number().nullable(),
  context_text: z.string(),
  truncated: z.number(),
  session_id: z.string(),
});
const Ev = z.looseObject({ id: z.number(), kind: z.string(), data: z.string() });
const Any = z.looseObject({});
const rows = (t: ReturnType<typeof setup>) => {
  // Asserted first, so a store without the table fails by assertion, not by an SQL error.
  const tables = t.sql("SELECT name FROM sqlite_master WHERE type = 'table'", Any);
  expect(JSON.stringify(tables)).toContain("owner_prompts");
  return t.sql("SELECT * FROM owner_prompts ORDER BY id", Row);
};
const events = (t: ReturnType<typeof setup>) =>
  t.sql("SELECT id, kind, data FROM events WHERE kind = 'owner_prompt' ORDER BY id", Ev);

describe("owner prompt capture", () => {
  test("a TL prompt stores one event and one row, and the text only in the row", async () => {
    const t = setup();
    const text = "please look at zebrafinch now\nsecond line é";
    await t.run(TL, "tl", typed(TL, text));
    expect(rows(t).map((r) => r.text)).toEqual([text]);
    expect(events(t)).toHaveLength(1);
    expect(events(t)[0]?.kind).toBe("owner_prompt");
    const data = JSON.parse(events(t)[0]?.data ?? "{}");
    expect(data).toMatchObject({ session: TL, role: "tl", project: "P" });
    expect(typeof data.prompt_id).toBe("number");
    expect(t.sql("SELECT 1 AS one FROM events WHERE data LIKE '%zebrafinch%'", Any)).toEqual([]);
    expect(
      t.sql("SELECT 1 AS one FROM owner_prompts WHERE text LIKE '%zebrafinch%'", Any),
    ).toHaveLength(1);
  });

  test("the word is absent from the log and from metrics --json, which counts the prompt", async () => {
    const t = setup();
    const { deps } = await t.run(TL, "tl", typed(TL, "zebrafinch please"));
    const logPath = join(t.home, ".devd", "devd.log");
    expect(existsSync(logPath)).toBe(true);
    expect(readFileSync(logPath, "utf8")).not.toContain("zebrafinch");
    t.handle.store.close();
    let out = "";
    const code = await main(["metrics", "--json"], { ...deps, out: (s) => (out += s) });
    expect(code).toBe(0);
    expect(out).not.toContain("zebrafinch");
    expect(JSON.parse(out).attention.owner_prompts).toBe(1);
  });

  test("an EM prompt stores one event and one row with the EM role", async () => {
    const t = setup();
    await t.run(EM, "em", typed(EM, "hello em"));
    expect(rows(t).map((r) => [r.role, r.text])).toEqual([["em", "hello em"]]);
    expect(events(t)).toHaveLength(1);
  });

  test("the kind of the event is owner_prompt, as on main", async () => {
    const t = setup();
    await t.run(TL, "tl", typed(TL, "x"));
    expect(events(t).map((e) => e.kind)).toEqual(["owner_prompt"]);
  });
});

describe("owner prompt context", () => {
  test("an open ask is the context; after its answer the newest message is; a prompt is not", async () => {
    const t = setup();
    const store = t.handle.store;
    const ask = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:P",
      to: "owner",
      text: "which one?",
    });
    store.close();
    await t.run(TL, "tl", typed(TL, "the first"));
    const open = rows(t)[0];
    expect(open?.context_kind).toBe("ask");
    expect(open?.context_ref).toBe(ask);
    expect(open?.context_text).toBe("which one?");
    const s2 = t.handle.store;
    s2.answerMessage(ask, "owner", "the first");
    s2.close();
    await t.run(TL, "tl", typed(TL, "again"));
    const after = rows(t)[1];
    expect(after?.context_kind).toBe("answer");
    await t.run(TL, "tl", typed(TL, "third"));
    expect(rows(t)[2]?.context_kind).toBe("answer");
  });

  test("with no message and no other event the context is none", async () => {
    const t = setup();
    t.handle.store.close();
    new Database(t.dbPath).run("DELETE FROM events");
    await t.run(TL, "tl", typed(TL, "alone"));
    expect(rows(t)[0]).toMatchObject({ context_kind: "none", context_ref: null, context_text: "" });
  });

  test("with only a non-prompt event the context is that event", async () => {
    const t = setup();
    t.handle.store.close();
    new Database(t.dbPath).run("DELETE FROM events");
    const s = Store.open(t.dbPath, t.clock);
    if (!s.ok) throw new Error("open");
    const id = s.value.appendEvent("session.idle", { session: TL });
    s.value.close();
    await t.run(TL, "tl", typed(TL, "one"));
    await t.run(TL, "tl", typed(TL, "two"));
    for (const r of rows(t)) {
      expect(r.context_kind).toBe("event");
      expect(r.context_ref).toBe(id);
      expect(r.context_text).toBe("session.idle");
    }
  });

  test("asks from and to the session are found, others are not; the copy is kept", async () => {
    const t = setup();
    const store = t.handle.store;
    const mine = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:P",
      to: "owner",
      text: "from me",
    });
    store.close();
    await t.run(TL, "tl", typed(TL, "p1"));
    expect(rows(t)[0]?.context_ref).toBe(mine);
    const s2 = t.handle.store;
    const toMe = s2.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "owner",
      to: TL,
      text: "to my id",
    });
    const other = s2.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "owner",
      to: "tl:Q",
      text: "to other",
    });
    s2.close();
    await t.run(TL, "tl", typed(TL, "p2"));
    expect(rows(t)[1]).toMatchObject({ context_ref: toMe, context_text: "to my id" });
    expect(rows(t)[1]?.context_ref).not.toBe(other);
    new Database(t.dbPath).run("UPDATE messages SET text = 'edited'");
    expect(rows(t)[1]?.context_text).toBe("to my id");
  });

  test("the newest of two open asks is chosen, and an answer to another ask does not close it", async () => {
    const t = setup();
    const store = t.handle.store;
    const a1 = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:P",
      to: "owner",
      text: "one",
    });
    const a2 = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:P",
      to: "owner",
      text: "two",
    });
    store.answerMessage(a1, "owner", "re one");
    store.close();
    await t.run(TL, "tl", typed(TL, "go"));
    expect(rows(t)[0]).toMatchObject({
      context_kind: "ask",
      context_ref: a2,
      context_text: "two",
    });
  });
});

describe("owner prompt limits", () => {
  test("a 40 KiB prompt and context are cut on a character boundary", async () => {
    const t = setup();
    const big = `${"a".repeat(16_383)}€${"b".repeat(40_000)}`;
    const store = t.handle.store;
    store.addMessage({ kind: "session-ask", type: "ask", from: "tl:P", to: "owner", text: big });
    store.close();
    await t.run(TL, "tl", typed(TL, big));
    const r = rows(t)[0];
    expect(r?.truncated).toBe(1);
    expect(r?.text).toBe("a".repeat(16_383));
    expect(r?.context_text).toBe("a".repeat(16_383));
  });

  test("a prompt within the limit is not marked cut", async () => {
    const t = setup();
    await t.run(TL, "tl", typed(TL, "short"));
    expect(rows(t)[0]?.truncated).toBe(0);
  });

  test("a failed event insert leaves no row, and the same capture works without the failure", () => {
    const t = setup();
    t.handle.store.close();
    const raw = new Database(t.dbPath);
    raw.run(
      "CREATE TRIGGER no_events BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'event refused'); END",
    );
    const s = Store.open(t.dbPath, t.clock);
    if (!s.ok) throw new Error("open");
    expect(typeof s.value.recordOwnerPrompt).toBe("function");
    const input = {
      uid: "u1",
      session_id: TL,
      role: "tl",
      project: "P",
      card_id: null,
      text: "x",
    };
    expect(() => s.value.recordOwnerPrompt(input, ON)).toThrow("event refused");
    expect(rows(t)).toEqual([]);
    expect(t.sql("SELECT kind FROM events WHERE kind LIKE '%owner%prompt%'", Any)).toEqual([]);
    raw.run("DROP TRIGGER no_events");
    raw.close();
    expect(s.value.recordOwnerPrompt(input, ON).status).toBe("stored");
    s.value.close();
    expect(rows(t)).toHaveLength(1);
    expect(events(t)).toHaveLength(1);
  });
});

describe("owner prompt provenance and input", () => {
  test("a session that is not a TL or EM, or has another hook id, stores no row", async () => {
    const t = setup();
    await t.run(ENG, "engineer", typed(ENG, "from engineer"));
    expect(rows(t)).toEqual([]);
    await t.run(TL, "tl", typed(OTHER, "wrong id"));
    expect(rows(t)).toEqual([]);
    expect(events(t)).toEqual([]);
    t.handle.store.close();
    new Database(t.dbPath).run(`DELETE FROM sessions WHERE session_id = '${TL}'`);
    await t.run(TL, "tl", typed(TL, "no row"));
    expect(rows(t)).toEqual([]);
  });

  test("an absent prompt, bad JSON and empty stdin store nothing and leave messages pending", async () => {
    for (const stdin of [typed(TL), "not json", ""]) {
      const t = setup();
      const s = t.handle.store;
      const id = s.addMessage({
        kind: "owner-line",
        type: "message",
        from: "owner",
        to: TL,
        text: "pending note",
      });
      s.close();
      const r = await t.run(TL, "tl", stdin);
      // The hook lists the pending message and acks none.
      expect(r.out).toContain("pending note");
      expect(t.handle.store.getMessage(id)?.acked_at).toBeNull();
      expect(rows(t)).toEqual([]);
      expect(events(t)).toEqual([]);
    }
  });
});

describe("owner prompt first-prompt skip", () => {
  const cases: [Role, string, string][] = [
    ["tl", TL, "tl:P"],
    ["em", EM, "em"],
  ];
  test.each(cases)(
    "the first prompt of a %s session stores nothing; the next stores one",
    async (role, id, name) => {
      const t = setup();
      const first = "the prompt devd sent";
      t.handle.store.setFirstPrompt(name, promptSha(first));
      await t.run(id, role, typed(id, first));
      expect(rows(t)).toEqual([]);
      expect(events(t)).toEqual([]);
      await t.run(id, role, typed(id, "the owner's own prompt"));
      expect(rows(t).map((r) => r.text)).toEqual(["the owner's own prompt"]);
      expect(events(t)).toHaveLength(1);
    },
  );
});
