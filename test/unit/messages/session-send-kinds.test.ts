import { Database } from "bun:sqlite";
/** A send between sessions gets its kind from the verb, and is delivered as before. */

import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { MESSAGE_KINDS } from "../../../src/core/message-kinds.ts";
import { routedToEm } from "../../../src/core/message-routes.ts";
import { ok } from "../../../src/core/result.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { pointsToPane } from "../../../src/sessions/lifecycle.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { tempDir } from "../../helpers/tmp.ts";

const EM = "00000000-0000-4000-8000-0000000000e1";
const OPS = "00000000-0000-4000-8000-0000000000c1";
const TL = "00000000-0000-4000-8000-0000000000a1";
const ENG = "00000000-0000-4000-8000-000000000001";
const SECRET = "session-send-secret";
const base: NewSession = {
  session_id: ENG,
  name: "eng:A-1",
  role: "engineer",
  card_id: "A-1",
  project: "p1",
  machine: "hq",
  runtime: "fake",
  handle: ENG,
  cwd: "/w",
  status: "running",
  started_at: 1,
};

function world(operator: boolean) {
  const clock = new FakeClock(5_000);
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "m",
      projects: { p1: { repo: "/p" } },
      operator: { enabled: operator },
    }),
  );
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.setOperatorOn(operator);
  store.insertSession(base);
  store.insertSession({ ...base, session_id: EM, name: "em", role: "em", card_id: null });
  store.insertSession({ ...base, session_id: OPS, name: "ops", role: "operator", card_id: null });
  store.insertSession({ ...base, session_id: TL, name: "tl:p1", role: "tl", card_id: null });
  for (const id of [ENG, EM, OPS, TL]) store.setSessionSecretHash(id, hashSessionSecret(SECRET));
  async function cli(argv: readonly string[], session?: string) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: {
        HOME: home,
        ...(session === undefined ? {} : { DEVD_SESSION_SECRET: SECRET, DEVD_SESSION_ID: session }),
      },
      cwd: home,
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
      codeHost: () => {
        throw new Error("no code host");
      },
      git: () => async () => ok({ exitCode: 0, stdout: "", stderr: "" }),
      readStdin: async () => "",
      noRecover: true,
    };
    const code = await main(argv, deps);
    return { code, out, err };
  }
  const last = () => {
    const row = store.getMessage(store.maxMessageId());
    if (row === null) throw new Error("nothing stored");
    return row;
  };
  const pending = (addr: string) => store.pendingMessages([addr]).map((m) => m.id);
  const tlRow = () => store.getSession(TL);
  return { store, cli, last, pending, tlRow, dbPath: join(home, ".devd", "devd.db") };
}

describe("a send between sessions, delivered to the address its sender gave", () => {
  test("an Engineer's ask to its team lead is a pending session-ask with its pointer", async () => {
    const w = world(false);
    expect((await w.cli(["ask", "tl:p1", "which key?"], ENG)).code).toBe(0);
    const row = w.last();
    expect(row).toMatchObject({ message_kind: "session-ask", type: "ask", to_addr: "tl:p1" });
    expect(w.pending("tl:p1")).toEqual([row.id]);
    const tl = w.tlRow();
    expect(tl !== null && pointsToPane(tl, row, false)).toBe(true);
  });

  test("an Engineer's tell with no --reply-to, and the EM's tell, are pending session-tells", async () => {
    const w = world(false);
    expect((await w.cli(["tell", "tl:p1", "A-1 needs a look"], ENG)).code).toBe(0);
    expect(w.last()).toMatchObject({ message_kind: "session-tell", to_addr: "tl:p1" });
    expect((await w.cli(["tell", "tl:p1", "take A-2 next"], EM)).code).toBe(0);
    expect(w.last()).toMatchObject({ message_kind: "session-tell", to_addr: "tl:p1" });
    expect(w.pending("tl:p1")).toHaveLength(2);
  });

  test("a team lead's ask to the EM is a pending session-ask, and a reply a session-answer", async () => {
    const w = world(false);
    expect((await w.cli(["ask", "em", "may I park A-1?"], TL)).code).toBe(0);
    const ask = w.last();
    expect(ask).toMatchObject({ message_kind: "session-ask", to_addr: "em" });
    expect(w.pending("em")).toEqual([ask.id]);
    const answered = await w.cli(["answer", String(ask.id), "yes"], EM);
    expect([answered.code, answered.err]).toEqual([0, ""]);
    const reply = w.last();
    expect(reply).toMatchObject({ message_kind: "session-answer", to_addr: TL });
    expect(w.pending(TL)).toEqual([reply.id]);
  });

  test("a line from the owner is an owner-line", async () => {
    const w = world(false);
    expect((await w.cli(["tell", "em", "hello"])).code).toBe(0);
    expect(w.last()).toMatchObject({
      message_kind: "owner-line",
      from_addr: "owner",
      to_addr: "em",
    });
  });

  test("a plain tell from a team lead to the EM is refused with the same text, and stores nothing", async () => {
    const w = world(false);
    const res = await w.cli(["tell", "em", "A-1 is done"], TL);
    expect(res.code).toBe(1);
    expect(res.err).toContain("a lead reaches its parent only by devd ask");
    expect(w.store.maxMessageId()).toBe(0);
  });

  test("an ask with the kind of a record is refused: a record is never an ask", () => {
    const w = world(false);
    expect(() =>
      w.store.addDevdMessage({
        kind: "engineer-ended-done",
        type: "ask",
        from: "devd",
        to: "tl:p1",
        text: "A-1 ended (done)",
      }),
    ).toThrow("record");
    expect(w.store.maxMessageId()).toBe(0);
  });
});

describe("with the operator split on", () => {
  test("a line from the owner to the EM stays at the EM, and its pointer is typed", async () => {
    const w = world(true);
    expect((await w.cli(["tell", "em", "hello"])).code).toBe(0);
    const row = w.last();
    expect(row).toMatchObject({ message_kind: "owner-line", to_addr: "em" });
    expect(routedToEm(row)).toBe(true);
  });

  test("the first reply to an open ask of the EM stays at the EM; a second goes to the operator", async () => {
    const w = world(true);
    expect(MESSAGE_KINDS).toContain("session-ask");
    const open = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "em",
      to: TL,
      text: "status?",
    });
    const answered = await w.cli(["tell", "em", "idle", "--reply-to", String(open)], TL);
    expect([answered.code, answered.err]).toEqual([0, ""]);
    const first = w.last();
    expect(first).toMatchObject({ message_kind: "session-answer", to_addr: "em" });
    expect(routedToEm(first)).toBe(true);
    const second = await w.cli(["tell", "em", "more", "--reply-to", String(open)], TL);
    expect([second.code, second.err]).toEqual([0, ""]);
    expect(w.last()).toMatchObject({ message_kind: "session-answer", to_addr: "ops" });
  });

  test("a tell from the EM to the owner is stored for the owner, not readdressed", async () => {
    const w = world(true);
    const res = await w.cli(
      ["tell", "owner", "BLOCKED: the card needs a key", "--kind", "owner-finding"],
      EM,
    );
    expect([res.code, res.err]).toEqual([0, ""]);
    expect(w.last()).toMatchObject({ message_kind: "session-tell", to_addr: "owner" });
    expect(w.pending("owner")).toHaveLength(1);
  });

  test("an ask with an explicit owner class stays at the EM; a routine ask to the owner is not at the owner", async () => {
    const w = world(true);
    expect((await w.cli(["ask", "em", "approve X?", "--kind", "owner-decision"], OPS)).code).toBe(
      0,
    );
    expect(w.last()).toMatchObject({
      message_kind: "session-ask",
      to_addr: "em",
      message_class: "owner-decision",
    });
    const routine = await w.cli(
      ["ask", "owner", "raise the cap?", "--class", "spec-cap-raise"],
      EM,
    );
    expect([routine.code, routine.err]).toEqual([0, ""]);
    const stored = w.last();
    expect(stored.message_kind).toBe("session-ask");
    expect(["em", "ops"]).toContain(stored.to_addr);
  });

  test("a repeat of an answered ask gets the copied answer with a kind", () => {
    expect(MESSAGE_KINDS).toContain("session-ask");
    expect(MESSAGE_KINDS).toContain("session-answer");
    const w = world(true);
    const ask = (): number =>
      w.store.addMessage({
        kind: "session-ask",
        type: "ask",
        from: "eng:A-1",
        to: "tl:p1",
        text: "which key?",
      });
    const id = ask();
    w.store.answerMessage(id, "tl:p1", "key 2");
    const repeat = ask();
    const copy = w.store.messagesOf(["eng:A-1"]).find((m) => m.reply_to === repeat);
    expect(copy).toMatchObject({ text: "key 2", message_kind: "session-answer" });
  });

  test("a repeat of an ask whose only answer is an old row with no kind gets a copy with a kind", () => {
    expect(MESSAGE_KINDS).toContain("session-answer");
    const w = world(true);
    const ask = (): number =>
      w.store.addMessage({
        kind: "session-ask",
        type: "ask",
        from: "eng:A-1",
        to: "tl:p1",
        text: "which key?",
      });
    const id = ask();
    // An answer stored before this card: a reply row with a null kind.
    const db = new Database(w.dbPath, { strict: true });
    db.query(
      `INSERT INTO messages (type, from_addr, to_addr, text, reply_to, created_at, acked_at)
       VALUES ('message', 'tl:p1', 'eng:A-1', 'key 2', $id, 1, 1)`,
    ).run({ id });
    db.close();
    expect(w.store.getMessage(w.store.maxMessageId())?.message_kind).toBeUndefined();
    const repeat = ask();
    const copy = w.store.messagesOf(["eng:A-1"]).find((m) => m.reply_to === repeat);
    expect(copy).toMatchObject({ text: "key 2", message_kind: "session-answer" });
    expect(w.pending("eng:A-1")).toContain(copy?.id ?? -1);
  });
});
