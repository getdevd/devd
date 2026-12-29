import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import {
  guardHqOwned,
  HQ_OWNED,
  LATEST_SCHEMA_VERSION,
  MIGRATIONS,
  type NewSession,
  type OutcomeRequest,
  Store,
} from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";

function opened(path = join(tempDir(), "devd.db"), hqOwned?: readonly string[]) {
  const res = Store.open(path, new FakeClock(5_000), hqOwned ? { hqOwned } : undefined);
  if (!res.ok) throw new Error(res.error.kind);
  return { store: res.value, path };
}

function session(over: Partial<NewSession> = {}): NewSession {
  return {
    session_id: S1,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "hq",
    runtime: "claude",
    handle: "h1",
    cwd: "/w/A-1",
    status: "running",
    started_at: 7_000,
    ...over,
  };
}

function req(over: Partial<OutcomeRequest> = {}): OutcomeRequest {
  return {
    outcome_id: "o-1",
    card: "A-1",
    session_id: S1,
    attempt: 0,
    form: "done",
    data: { card: "A-1", session: S1, summary: "all done" },
    reason: "done",
    ...over,
  };
}

/** Every row the call could touch, read through a second connection. */
function snapshot(path: string) {
  const db = new Database(path, { readonly: true });
  const all = (sql: string) => db.query(sql).all();
  const out = {
    events: all("SELECT * FROM events ORDER BY id"),
    outcomes: all("SELECT * FROM outcomes ORDER BY outcome_id"),
    messages: all("SELECT * FROM messages ORDER BY id"),
    sessions: all("SELECT * FROM sessions ORDER BY session_id"),
  };
  db.close();
  return out;
}

function count(path: string, sql: string): number {
  const db = new Database(path, { readonly: true });
  const n = z.object({ n: z.number() }).parse(db.query(sql).get()).n;
  db.close();
  return n;
}

/** Asserts the method exists, so a build without it fails by assertion, not by a TypeError. */
function ready(store: Store): void {
  expect(typeof store.recordOutcome).toBe("function");
}

const kindCount = (path: string, kind: string) =>
  count(path, `SELECT count(*) AS n FROM events WHERE kind = '${kind}'`);

describe("recordOutcome", () => {
  test("done: one event, one outcomes row, the exit and one tell", () => {
    const { store, path } = opened();
    ready(store);
    store.insertSession(session());
    const res = store.recordOutcome(req());
    expect(kindCount(path, "card.done")).toBe(1);
    const events = store.cardEvents("A-1").filter((e) => e.kind === "card.done");
    expect(events[0]?.data).toEqual({ card: "A-1", session: S1, summary: "all done" });
    expect(res).toEqual({ event_id: events[0]?.id ?? -1, repeated: false });
    const db = new Database(path, { readonly: true });
    expect(db.query("SELECT event_id FROM outcomes").all()).toEqual([{ event_id: res.event_id }]);
    db.close();
    expect(store.getSession(S1)).toMatchObject({ status: "gone", exit_reason: "done" });
    expect(kindCount(path, "session.exit")).toBe(1);
    expect(store.messagesOf(["tl:p1"])).toHaveLength(1);
  });

  test("blocked: a card.blocked event, no card.done, a tell naming the block", () => {
    const { store, path } = opened();
    ready(store);
    store.insertSession(session({ session_id: S2, name: "eng:A-2", card_id: "A-2" }));
    const ask = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: S2,
      to: "tl:p1",
      text: "need a key\nCard: A-2; project: p1",
    });
    const data = { card: "A-2", session: S2, reason: "need a key" };
    store.recordOutcome(
      req({
        outcome_id: "o-2",
        card: "A-2",
        session_id: S2,
        form: "blocked",
        reason: "blocked",
        data: { ...data, ask: String(ask) },
      }),
    );
    expect(kindCount(path, "card.blocked")).toBe(1);
    expect(kindCount(path, "card.done")).toBe(0);
    expect(store.getSession(S2)).toMatchObject({ status: "gone", exit_reason: "blocked" });
    expect(kindCount(path, "session.exit")).toBe(1);
    const tells = store.messagesOf(["tl:p1"]).filter((m) => m.type !== "ask");
    expect(tells).toHaveLength(1);
    // With the ask of the block stored, the exit tell points to it.
    expect(tells[0]?.text).toContain(`blocked: see ask ${ask}`);
    const stored = store.cardEvents("A-2").filter((e) => e.kind === "card.blocked");
    expect(stored.map((e) => e.data)).toEqual([data]);
    // The block stops the session for the answer to its one ask: the stop and its condition are one event.
    const asks = store.messagesOf(["tl:p1"]).filter((m) => m.type === "ask");
    expect(asks).toHaveLength(1);
    expect(asks[0]?.id).toBe(ask);
    const stops = store.eventsOfKind("tick.wait-stop");
    expect(stops).toHaveLength(1);
    expect(stops[0]?.data).toMatchObject({
      session: S2,
      rule: "blocked",
      condition: { kind: "reply", ref: String(asks[0]?.id) },
    });
  });

  test("the same call again after the session is gone is a repeat", () => {
    const { store, path } = opened();
    ready(store);
    store.insertSession(session());
    const first = store.recordOutcome(req());
    const before = snapshot(path);
    const again = store.recordOutcome(req());
    expect(again).toEqual({ event_id: first.event_id, repeated: true });
    expect(snapshot(path)).toEqual(before);
    expect(kindCount(path, "session.exit")).toBe(1);
    expect(store.messagesOf(["tl:p1"])).toHaveLength(1);
  });

  test("the same id with other content is refused and changes nothing", () => {
    const { store, path } = opened();
    ready(store);
    store.insertSession(session());
    store.insertSession(session({ session_id: S2, name: "eng:A-2", card_id: "A-2" }));
    const blocked = (r: string) =>
      req({
        outcome_id: "b",
        card: "A-2",
        session_id: S2,
        form: "blocked",
        reason: "blocked",
        data: { card: "A-2", session: S2, reason: r },
      });
    store.recordOutcome(blocked("a"));
    store.recordOutcome(req());
    const before = snapshot(path);
    expect(() => store.recordOutcome(blocked("b"))).toThrow("other content");
    expect(() =>
      store.recordOutcome(
        req({ data: { card: "A-1", session: S1, summary: "all done", extra: 1 } }),
      ),
    ).toThrow("other content");
    expect(snapshot(path)).toEqual(before);
  });

  test("content is canonical: key order does not matter, stored keys are sorted", () => {
    const { store, path } = opened();
    ready(store);
    store.insertSession(session());
    const first = store.recordOutcome(
      req({ data: { card: "A-1", session: S1, z: { b: 1, a: [{ y: 1, x: 2 }] }, m: 1 } }),
    );
    const again = store.recordOutcome({
      reason: "done",
      form: "done",
      attempt: 0,
      session_id: S1,
      card: "A-1",
      outcome_id: "o-1",
      data: { m: 1, z: { a: [{ x: 2, y: 1 }], b: 1 }, session: S1, card: "A-1" },
    });
    expect(again).toEqual({ event_id: first.event_id, repeated: true });
    const db = new Database(path, { readonly: true });
    const row = z
      .object({ content: z.string() })
      .parse(db.query("SELECT content FROM outcomes").get());
    db.close();
    expect(row.content).toBe(
      `{"attempt":0,"card":"A-1","data":{"card":"A-1","m":1,"session":"${S1}","z":{"a":[{"x":2,"y":1}],"b":1}},"form":"done","reason":"done","session_id":"${S1}"}`,
    );
  });

  describe("refusals write nothing", () => {
    const cases: [string, (s: Store) => void, Partial<OutcomeRequest>][] = [
      ["an unknown session", () => {}, { session_id: S2, data: { card: "A-1", session: S2 } }],
      ["a session of another card", (s) => s.insertSession(session({ card_id: "B-1" })), {}],
      [
        "a session that is no engineer",
        (s) => s.insertSession(session({ role: "tl", card_id: "A-1" })),
        {},
      ],
      [
        "an attempt that is not the current one",
        (s) => {
          s.insertSession(session());
          s.appendEvent("session.resume", { session: S1 });
        },
        {},
      ],
      [
        "data.card other than card",
        (s) => s.insertSession(session()),
        { data: { card: "B-1", session: S1 } },
      ],
      [
        "data.session other than session_id",
        (s) => s.insertSession(session()),
        { data: { card: "A-1", session: S2 } },
      ],
      ["a reason other than the form", (s) => s.insertSession(session()), { reason: "blocked" }],
    ];
    for (const [name, setup, over] of cases) {
      test(name, () => {
        const { store, path } = opened();
        ready(store);
        setup(store);
        const before = snapshot(path);
        expect(() => store.recordOutcome(req(over))).toThrow();
        expect(snapshot(path)).toEqual(before);
      });
    }

    test("an old attempt is refused and the new one accepted", () => {
      const { store } = opened();
      ready(store);
      store.insertSession(session());
      const resume = store.appendEvent("session.resume", { session: S1 });
      expect(() => store.recordOutcome(req({ attempt: 0 }))).toThrow();
      expect(store.recordOutcome(req({ attempt: resume })).repeated).toBe(false);
    });
  });

  describe("rollback", () => {
    const triggers: [string, string][] = [
      ["sessions", "UPDATE"],
      ["outcomes", "INSERT"],
    ];
    for (const [table, when] of triggers) {
      test(`a trigger on ${table} undoes the whole call`, () => {
        const { store, path } = opened();
        ready(store);
        store.insertSession(session());
        const other = new Database(path);
        other.run(
          `CREATE TRIGGER boom BEFORE ${when} ON ${table} BEGIN SELECT RAISE(ABORT, 'boom'); END`,
        );
        const before = snapshot(path);
        expect(() => store.recordOutcome(req())).toThrow("boom");
        expect(snapshot(path)).toEqual(before);
        expect(store.getSession(S1)?.status).toBe("running");
        other.run("DROP TRIGGER boom");
        other.close();
        expect(store.recordOutcome(req()).repeated).toBe(false);
        expect(kindCount(path, "card.done")).toBe(1);
        expect(kindCount(path, "session.exit")).toBe(1);
      });
    }
  });

  describe("a null session", () => {
    const nul = (over: Partial<OutcomeRequest> = {}) =>
      req({ session_id: null, attempt: null, data: { card: "A-1" }, ...over });

    test("writes the event and the row, records no exit, and repeats", () => {
      const { store, path } = opened();
      ready(store);
      const first = store.recordOutcome(nul());
      expect(kindCount(path, "card.done")).toBe(1);
      expect(kindCount(path, "session.exit")).toBe(0);
      expect(store.recordOutcome(nul())).toEqual({ event_id: first.event_id, repeated: true });
    });

    test("one null of the pair is refused", () => {
      const { store, path } = opened();
      ready(store);
      store.insertSession(session());
      const before = snapshot(path);
      expect(() => store.recordOutcome(req({ attempt: null }))).toThrow();
      expect(() => store.recordOutcome(nul({ attempt: 0 }))).toThrow();
      expect(snapshot(path)).toEqual(before);
    });
  });
});

describe("the outcomes table", () => {
  test("a database at the previous version opens with its rows and the new table", () => {
    const path = join(tempDir(), "d.db");
    const db = new Database(path, { create: true, strict: true });
    const prev = MIGRATIONS.filter((m) => m.version < LATEST_SCHEMA_VERSION);
    for (const m of prev) {
      db.run(m.sql);
      m.after?.(db, 0);
    }
    db.run(`PRAGMA user_version = ${LATEST_SCHEMA_VERSION - 1}`);
    db.run(`INSERT INTO events (at, kind, data) VALUES (1, 'card.done', '{"card":"A-1"}')`);
    const seeded = opened(join(tempDir(), "seed.db"));
    seeded.store.insertSession(session());
    const sessionRow = seeded.store.getSession(S1);
    seeded.store.close();
    expect(sessionRow).not.toBeNull();
    if (sessionRow === null) return;
    // The previous version has no column of the unreachable facts: the migration adds them as null.
    const later = [
      "stopping_since",
      ...Object.keys(sessionRow).filter((c) => c.startsWith("unreachable_")),
      "power_state",
      "last_activity_at",
      "liveness",
      "stop_actor",
      "stop_reason",
      "state",
      "substate",
      "seq",
      ...Object.keys(sessionRow).filter((c) => c.startsWith("wait_")),
    ];
    const cols = Object.keys(sessionRow).filter((c) => !later.includes(c));
    db.query(
      `INSERT INTO sessions (${cols.join(",")}) VALUES (${cols.map((c) => `$${c}`).join(",")})`,
    ).run(Object.fromEntries(cols.map((c) => [c, Reflect.get(sessionRow, c)])));
    db.close();
    const { store } = opened(path);
    expect(store.getSession(S1)).toEqual(sessionRow);
    expect(store.schemaVersion()).toBe(LATEST_SCHEMA_VERSION);
    expect(store.cardEvents("A-1")).toHaveLength(1);
    store.close();
    const raw = new Database(path);
    expect(raw.query("SELECT name FROM sqlite_master WHERE name = 'outcomes'").all()).toHaveLength(
      1,
    );
    raw.run("INSERT INTO outcomes VALUES ('x', 1, '{}')");
    expect(() => raw.run("INSERT INTO outcomes VALUES ('x', 1, '{}')")).toThrow();
    raw.close();
  });

  test("the schema is at version 134", () => {
    expect(LATEST_SCHEMA_VERSION).toBe(151);
  });

  test("a worker's store refuses a direct insert", () => {
    expect(HQ_OWNED).toContain("outcomes");
    const { store, path } = opened();
    store.close();
    const db = new Database(path, { strict: true });
    guardHqOwned(db, HQ_OWNED);
    expect(() => db.run("INSERT INTO outcomes VALUES ('x', 1, '{}')")).toThrow("owned by HQ");
    db.close();
    const { store: again } = opened(path, HQ_OWNED);
    expect(() =>
      again.recordOutcome(req({ session_id: null, attempt: null, data: { card: "A-1" } })),
    ).toThrow("owned by HQ");
  });
});

test("a block with no ask of its own writes no stop", () => {
  const { store } = opened();
  ready(store);
  store.insertSession(session({ session_id: S2, name: "eng:A-2", card_id: "A-2" }));
  const unrelated = store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: S2,
    to: "tl:p1",
    text: "another question",
  });
  for (const ask of [undefined, String(unrelated + 99)])
    store.recordBlockedStop(S2, "A-2", "need a key", ask);
  expect(store.eventsOfKind("tick.wait-stop")).toEqual([]);
});
