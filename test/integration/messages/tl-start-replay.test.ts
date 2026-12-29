import { Database } from "bun:sqlite";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { addressesOf } from "../../../src/messages/address.ts";
import { engineerRepo } from "../../helpers/engineer-repo.ts";
import { tempDir } from "../../helpers/tmp.ts";

setDefaultTimeout(60_000);

const id = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`;
const A = id(1);
const B = id(2);
const C = id(3);
const ENG = id(10);
const ENG2 = id(11);

function open(path = join(tempDir(), "devd.db")): Store {
  const res = Store.open(path, new FakeClock(5_000));
  if (!res.ok) throw new Error(res.error.kind);
  return res.value;
}

function tl(session_id: string, started_at: number, project = "p1"): NewSession {
  return {
    session_id,
    name: `tl:${project}`,
    role: "tl",
    card_id: null,
    project,
    machine: "hq",
    runtime: "claude",
    handle: `h-${session_id}`,
    cwd: "/w",
    status: "running",
    started_at,
  };
}

function eng(session_id: string, card: string): NewSession {
  return {
    ...tl(session_id, 6_000),
    name: `eng:${card}`,
    role: "engineer",
    card_id: card,
  };
}

/** Stops the TL, as a restart does, and starts the next one. */
function restart(store: Store, from: string, to: string, at: number) {
  store.recordSessionExit(from, "stop");
  store.insertSession(tl(to, at));
}

function block(store: Store, session: string, card: string, reason: string) {
  store.appendEvent("card.blocked", { card, session, reason });
  store.recordSessionExit(session, "blocked");
}

const at = (store: Store, addr: string) =>
  store.messagesOf([addr]).filter((m) => m.to_addr === addr);
const send = (store: Store, to: string, text: string, type: "message" | "ask" = "message") =>
  store.addMessage({ kind: "session-tell", type, from: "devd", to, text });

/** Runs the replay; a base without it fails here by assertion. */
function replay(store: Store, session: string): number {
  expect(typeof Reflect.get(store, "replayToTl")).toBe("function");
  return store.replayToTl(session);
}

const NOTICE = (card: string, why: string) => `${card} ended (blocked: ${why})`;

/** Removes the exit notices of Engineers, so a blocked Engineer has no notice. */
function dropNotices(path: string) {
  const raw = new Database(path);
  raw.run("DELETE FROM messages WHERE from_addr = 'devd' AND text LIKE '% ended (%)'");
  raw.close();
}

describe("the replay on a TL start", () => {
  test("a blocked notice sent to A moves to B once, with its id and text", () => {
    const path = join(tempDir(), "devd.db");
    const store = open(path);
    store.insertSession(tl(A, 1_000));
    store.insertSession(eng(ENG, "A-1"));
    block(store, ENG, "A-1", "need a key");
    // Keep one notice, addressed to A's session, as the original.
    dropNotices(path);
    const text = NOTICE("A-1", "need a key");
    const msgId = send(store, A, text);
    restart(store, A, B, 2_000);
    replay(store, B);
    const copies = store.messagesOf([A, B, "tl:p1"]).filter((m) => m.text === text);
    expect(copies.map((m) => [m.id, m.to_addr, m.text])).toEqual([[msgId, B, text]]);
  });

  test("a notice with the old slot suffix counts as told", () => {
    const path = join(tempDir(), "devd.db");
    const store = open(path);
    store.insertSession(tl(A, 1_000));
    store.insertSession(eng(ENG, "A-1"));
    block(store, ENG, "A-1", "need a key");
    dropNotices(path);
    send(store, A, `${NOTICE("A-1", "need a key")}; a slot is free`);
    restart(store, A, B, 2_000);
    replay(store, B);
    const texts = store.messagesOf([A, B, "tl:p1"]).map((m) => m.text);
    expect(texts).toEqual([`${NOTICE("A-1", "need a key")}; a slot is free`]);
  });

  test("an open ask moves to B; once B acked it, C gets none", () => {
    const store = open();
    store.insertSession(tl(A, 1_000));
    const ask = send(store, A, "which way?", "ask");
    restart(store, A, B, 2_000);
    replay(store, B);
    expect(at(store, B).map((m) => m.id)).toEqual([ask]);
    expect(at(store, A)).toEqual([]);
    store.ackMessages([ask], [B]);
    restart(store, B, C, 3_000);
    replay(store, C);
    expect(at(store, C)).toEqual([]);
  });

  test("an unacked message moves; an acked one stays at A", () => {
    const store = open();
    store.insertSession(tl(A, 1_000));
    const pending = send(store, A, "pending");
    const done = send(store, A, "done");
    store.ackMessages([done], [A]);
    restart(store, A, B, 2_000);
    replay(store, B);
    expect(at(store, B).map((m) => m.id)).toEqual([pending]);
    expect(at(store, A).map((m) => m.id)).toEqual([done]);
  });

  test("a blocked Engineer gets one notice, a running one none, a second start adds none", () => {
    const path = join(tempDir(), "devd.db");
    const store = open(path);
    store.insertSession(tl(A, 1_000));
    store.insertSession(eng(ENG, "A-1"));
    store.insertSession(eng(ENG2, "A-2"));
    block(store, ENG, "A-1", "need a key");
    dropNotices(path);
    restart(store, A, B, 2_000);
    expect(replay(store, B)).toBe(1);
    const mine = at(store, B);
    expect(mine.map((m) => m.text)).toEqual([NOTICE("A-1", "need a key")]);
    restart(store, B, C, 3_000);
    replay(store, C);
    const all = store.messagesOf([A, B, C, "tl:p1"]).map((m) => [m.text, m.to_addr]);
    expect(all).toEqual([[NOTICE("A-1", "need a key"), C]]);
  });

  test("an acked notice is not made again", () => {
    const path = join(tempDir(), "devd.db");
    const store = open(path);
    store.insertSession(tl(A, 1_000));
    store.insertSession(eng(ENG, "A-1"));
    block(store, ENG, "A-1", "x");
    dropNotices(path);
    restart(store, A, B, 2_000);
    replay(store, B);
    store.ackMessages(
      at(store, B).map((m) => m.id),
      [B],
    );
    restart(store, B, C, 3_000);
    expect(replay(store, C)).toBe(0);
    expect(at(store, C)).toEqual([]);
  });

  test("a queued role message reaches B; a live one reaches B and not A", () => {
    const store = open();
    store.insertSession(tl(A, 1_000));
    const queued = send(store, "tl:p1", "queued");
    restart(store, A, B, 2_000);
    replay(store, B);
    const inbox = (key: string) => {
      const addrs = addressesOf(key, store, ["p1"]);
      if (!addrs.ok) throw new Error(addrs.error);
      return store.pendingMessages(addrs.value).map((m) => m.id);
    };
    expect(inbox(B)).toEqual([queued]);
  });

  test("a live role message after B started is in B's inbox", () => {
    const store = open();
    store.insertSession(tl(A, 1_000));
    restart(store, A, B, 2_000);
    replay(store, B);
    const live = send(store, "tl:p1", "live");
    const inbox = (key: string) => {
      const addrs = addressesOf(key, store, ["p1"]);
      if (!addrs.ok) throw new Error(addrs.error);
      return store.pendingMessages(addrs.value).map((m) => m.id);
    };
    expect(inbox(B)).toEqual([live]);
  });

  test("another project is unchanged; with A still listed, only the newest gets the replay", () => {
    const store = open();
    store.insertSession(tl(A, 1_000));
    store.insertSession({ ...tl(id(5), 1_500, "p2"), name: "tl:p2" });
    const other = send(store, id(5), "p2 item");
    const mineA = send(store, A, "p1 item");
    store.insertSession({ ...tl(B, 2_000), name: "tl:p1b" });
    replay(store, B);
    expect(at(store, id(5)).map((m) => m.id)).toEqual([other]);
    expect(at(store, B).map((m) => m.id)).toEqual([mineA]);
  });

  test("a delayed replay of B changes nothing once C has replayed", () => {
    const path = join(tempDir(), "devd.db");
    const store = open(path);
    store.insertSession(tl(A, 1_000));
    const item = send(store, A, "item");
    restart(store, A, B, 2_000);
    restart(store, B, C, 3_000);
    replay(store, C);
    expect(at(store, C).map((m) => m.id)).toEqual([item]);
    // A blocked Engineer with no notice appears before the stale replay runs.
    store.insertSession(eng(ENG, "A-1"));
    block(store, ENG, "A-1", "late");
    dropNotices(path);
    const before = JSON.stringify(store.messagesOf([A, B, C]));
    expect(replay(store, B)).toBe(0);
    expect(at(store, C).map((m) => m.id)).toEqual([item]);
    expect(JSON.stringify(store.messagesOf([A, B, C]))).toBe(before);
    expect(store.messagesOf([A, B, C]).some((m) => m.text.includes("A-1 ended"))).toBe(false);
  });

  test("a failed transaction leaves every item at its old address; a later start moves it", () => {
    const path = join(tempDir(), "devd.db");
    const store = open(path);
    store.insertSession(tl(A, 1_000));
    store.insertSession(eng(ENG, "A-1"));
    block(store, ENG, "A-1", "x");
    dropNotices(path);
    const item = send(store, A, "item");
    restart(store, A, B, 2_000);
    const raw = new Database(path);
    raw.run(
      `CREATE TRIGGER boom AFTER INSERT ON messages WHEN NEW.from_addr = 'devd' BEGIN SELECT RAISE(ABORT, 'boom'); END`,
    );
    expect(() => replay(store, B)).toThrow("boom");
    expect(at(store, A).map((m) => m.id)).toEqual([item]);
    expect(at(store, B)).toEqual([]);
    raw.run("DROP TRIGGER boom");
    raw.close();
    replay(store, B);
    expect(at(store, A)).toEqual([]);
    expect(at(store, B).map((m) => m.text)).toEqual(["item", NOTICE("A-1", "x")]);
  });
});

describe("the real start command", () => {
  test("B shows the blocked notice once with the original id; C shows none", async () => {
    const t = await engineerRepo();
    const started = async () => {
      const res = await t.cli(["spawn", "tl", "--project", "p1"]);
      if (res.code !== 0) throw new Error(res.err);
      await t.runner.drain();
      return t.db(
        (s) =>
          s
            .listSessions()
            .filter((x) => x.role === "tl")
            .at(-1)?.session_id ?? "",
      );
    };
    const a = await started();
    await t.spawn("A-1");
    const engId = t.db((s) => s.listSessions().find((x) => x.name === "eng:A-1")?.session_id ?? "");
    const noticeId = t.db((s) => {
      s.appendEvent("card.blocked", { card: "A-1", session: engId, reason: "need a key" });
      s.recordSessionExit(engId, "blocked");
      return s.messagesOf(["tl:p1"]).filter((m) => m.text.startsWith("A-1 ended"))[0]?.id ?? 0;
    });
    expect(noticeId).toBeGreaterThan(0);
    // The notice was read by the TL's session id on its way to A.
    t.db((s) => s.recordSessionExit(a, "stop"));
    const b = await started();
    const inbox = async (who: string) => {
      const res = await t.cli(["inbox", "--json"], t.repo.dir, {
        DEVD_SESSION_SECRET: t.runner.secretOf(who),
        DEVD_SESSION_ID: who,
      });
      return res.out;
    };
    // The start text of B lists the notice once with its original id and acks it.
    const start = t.runner.specs.at(-1)?.firstMessage ?? "";
    expect(start.split(`id ${noticeId}:`).length - 1).toBe(1);
    expect(start).toContain("A-1 ended (blocked: need a key)");
    expect(await inbox(b)).not.toContain("A-1 ended");
    t.db((s) => s.recordSessionExit(b, "stop"));
    const c = await started();
    expect(c).not.toBe(b);
    expect(await inbox(c)).not.toContain("A-1 ended");
    expect(
      t.db((s) => s.messagesOf([a, b, c, "tl:p1"]).filter((m) => m.text.startsWith("A-1 ended")))
        .length,
    ).toBe(1);
  });
});
