/** The key reads of the store, the hand parse of event rows, one tracker card and the live sessions. */
import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import {
  type EventMatch,
  EventRow,
  eventCandidateSql,
  eventMatches,
  eventReadCounts,
  eventRowZod,
  eventsOfKindSql,
  MAX_EVENT_ID_SQL,
  type NewSession,
  parseEventRow,
  parseEventRows,
  Store,
  TRACKER_CARD_ROW_SQL,
  type TrackerCardRow,
} from "../../../src/core/store.ts";
import { readCardState } from "../../../src/sessions/admit.ts";
import { engineerCardHolds, newCardReads } from "../../../src/sessions/lifecycle.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;

function open(): { store: Store; path: string } {
  const path = join(tempDir(), "devd.db");
  const res = Store.open(path, new FakeClock(NOW));
  if (!res.ok) throw new Error(res.error.kind);
  return { store: res.value, path };
}

/** Inserts rows with their data text as given, so a test can store text `appendEvent` never writes. */
function rawInsert(path: string, rows: readonly (readonly [string, string])[], at = NOW): void {
  const db = new Database(path);
  db.run("PRAGMA busy_timeout = 5000");
  const insert = db.prepare("INSERT INTO events (at, kind, data, ev_key) VALUES (?, ?, ?, ?)");
  // The stored key of a row, as `appendEvent` writes it: a text `key` of a JSON object.
  const keyOf = (data: string): string | null => {
    try {
      const k: unknown = z.looseObject({ key: z.unknown() }).parse(JSON.parse(data)).key;
      return typeof k === "string" ? k : null;
    } catch {
      return null;
    }
  };
  db.transaction(() => {
    for (const [kind, data] of rows) insert.run(at, kind, data, keyOf(data));
  })();
  db.close();
}

/** What the old whole-kind read gives for a key read. */
const reference = (store: Store, kinds: readonly string[], match: EventMatch) =>
  store.eventsOfKind(...kinds).filter((e) => eventMatches(e, match));

function walk(store: Store, kinds: readonly string[], match: EventMatch, stopAfter = Infinity) {
  const seen: number[] = [];
  store.eachEventNewestFirst(kinds, match, (e) => {
    seen.push(e.id);
    return seen.length < stopAfter;
  });
  return seen;
}

describe("key reads equal the whole-kind read filtered in code", () => {
  test("type mismatches, missing fields, surrogates, unsafe integers, two fields, kinds, pages", () => {
    const { store, path } = open();
    const rows: [string, string][] = [];
    // 130 rows of each value spread over two kinds, so a walk crosses page boundaries.
    for (let i = 0; i < 130; i++) {
      rows.push(["x.a", JSON.stringify({ f: "5", g: i % 2 })]);
      rows.push(["x.b", JSON.stringify({ f: 5, g: i % 3 })]);
      rows.push(["x.a", JSON.stringify({ other: "5" })]);
      if (i % 10 === 0) rows.push(["x.c", JSON.stringify({ f: 5 })]);
    }
    rows.push(["x.a", '{"f":true}']);
    rows.push(["x.a", '{"f":1}']);
    rows.push(["x.a", '{"f":1.0}']);
    rows.push(["x.b", '{"f":"1"}']);
    rows.push(["x.a", '{"f":"\\ud800"}']);
    rows.push(["x.a", '{"f":"\\ufffd"}']);
    rows.push(["x.a", '{"f":9007199254740993}']);
    rows.push(["x.a", '{"f":9007199254740992}']);
    rows.push(["x.a", '{"f":[5]}']);
    rows.push(["x.a", '{"f":{"a":1}}']);
    rows.push(["x.a", '{"f":null}']);
    rawInsert(path, rows);
    const kindsCases: string[][] = [["x.a"], ["x.b"], ["x.a", "x.b"], ["x.b", "x.a", "x.c"]];
    const matches: EventMatch[] = [
      { f: 5 },
      { f: "5" },
      { f: 1 },
      { f: "1" },
      { f: "true" },
      { f: "\ud800" },
      { f: "�" },
      { f: 9007199254740992 },
      { f: 2 ** 60 },
      { f: "[5]" },
      { f: '{"a":1}' },
      { f: "null" },
      { f: 5, g: 1 },
      { f: "5", g: 1 },
      { g: 0 },
      { missing: "5" },
      { f: 1.5 },
    ];
    let compared = 0;
    for (const kinds of kindsCases)
      for (const match of matches) {
        const want = reference(store, kinds, match);
        const label = JSON.stringify({ kinds, match });
        expect([label, store.eventWhere(kinds, match, "oldest")]).toEqual([label, want[0] ?? null]);
        expect([label, store.eventWhere(kinds, match, "newest")]).toEqual([
          label,
          want.at(-1) ?? null,
        ]);
        expect([label, store.eventExists(kinds, match)]).toEqual([label, want.length > 0]);
        const ids = want.map((e) => e.id).reverse();
        expect([label, walk(store, kinds, match)]).toEqual([label, ids]);
        expect([label, walk(store, kinds, match, 3)]).toEqual([label, ids.slice(0, 3)]);
        const after = want[Math.floor(want.length / 2)]?.id ?? 0;
        const above: number[] = [];
        store.eachEventNewestFirst(kinds, match, (e) => void above.push(e.id), after);
        expect([label, above]).toEqual([label, ids.filter((id) => id > after)]);
        compared++;
      }
    expect(compared).toBe(kindsCases.length * matches.length);
    // The page size is 50 and the busiest value has 260 matches: the walks crossed pages.
    expect(reference(store, ["x.a", "x.b"], { f: 5 }).length).toBeGreaterThan(100);
    store.close();
  });

  test("a walk does not visit a matching row another connection commits after it started", () => {
    const { store, path } = open();
    for (let i = 0; i < 120; i++) store.appendEvent("tick.run", { project: "p", i });
    const other = Store.open(path, new FakeClock(NOW));
    if (!other.ok) throw new Error(other.error.kind);
    const added: number[] = [];
    const seen: number[] = [];
    store.eachEventNewestFirst("tick.run", { project: "p" }, (e) => {
      // A visit runs with no statement open, so the other connection can write between pages.
      if (seen.length % 50 === 0) added.push(other.value.appendEvent("tick.run", { project: "p" }));
      seen.push(e.id);
      return true;
    });
    expect(seen).toHaveLength(120);
    expect(added.length).toBeGreaterThan(1);
    for (const id of added) expect(seen).not.toContain(id);
    other.value.close();
    store.close();
  });

  test("inside an open transaction the key reads see its own writes", () => {
    const { store } = open();
    const got = store.atomicallyNow(() => {
      const id = store.appendEvent("card.landed", { card: "A-1", connection: "c" });
      return [id, store.eventWhere("card.landed", { card: "A-1" }, "newest")?.id];
    });
    expect(got[1]).toBe(got[0]);
    store.close();
  });

  test("eventsOfKind with since keeps the rows at or after it, above after", () => {
    const { store, path } = open();
    rawInsert(path, [["k.a", "{}"]], 100);
    rawInsert(path, [["k.a", "{}"]], 200);
    rawInsert(path, [["k.b", "{}"]], 200);
    rawInsert(path, [["k.a", "{}"]], 300);
    const all = store.eventsOfKind("k.a");
    expect(store.eventsOfKind({ since: 200 }, "k.a")).toEqual(all.filter((e) => e.at >= 200));
    const after = all[1]?.id ?? 0;
    expect(store.eventsOfKind({ since: 100, after }, "k.a")).toEqual(
      all.filter((e) => e.id > after),
    );
    store.close();
  });
});

/** HQ's row counts: the kinds the converted sites read, and the tracker cards. */
function hqStore(): { store: Store; path: string } {
  const { store, path } = open();
  const rows: [string, string][] = [];
  for (let i = 0; i < 10_947; i++)
    rows.push(["tick.error", JSON.stringify({ project: `p${i % 7}`, error: "e", card: null })]);
  for (let i = 0; i < 5_909; i++)
    rows.push(["tick.run", JSON.stringify({ project: `p${i % 7}`, unreachable: [] })]);
  for (let i = 0; i < 2_000; i++) {
    rows.push(["card.landed", JSON.stringify({ card: `A-${i}`, connection: "c" })]);
    rows.push(["tick.act", JSON.stringify({ key: `k${i}`, session: `s${i}` })]);
    rows.push(["spec.cap-reminded", JSON.stringify({ card: `A-${i}`, notice: i, message: i })]);
    rows.push(["owner.push-class", JSON.stringify({ message: i, push_kind: "x" })]);
    rows.push(["verify.attempt", JSON.stringify({ card: `A-${i}`, outcome: "passed" })]);
    rows.push(["card.done", JSON.stringify({ card: `A-${i}`, session: `s${i}` })]);
  }
  rawInsert(path, rows);
  for (let i = 0; i < 2_137; i++)
    store.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse(`A-${i}`),
      title: "t",
      state_id: "s",
      state_name: "Todo",
      url: "u",
      refreshed_at: 1,
    });
  return { store, path };
}

const ORDERS: readonly ("oldest" | "newest")[] = ["oldest", "newest"];

/** Every candidate read the key reads make, for the fields the converted sites match, and the since reads. */
function addedStatements(): string[] {
  const where = (fields: readonly string[]) =>
    fields.map((f) => `json_extract(data, '$.${f}') = ?`).join(" AND ");
  const fieldSets = [
    ["card"],
    ["card", "connection"],
    ["session"],
    ["key"],
    ["project"],
    ["message"],
    ["notice"],
    ["key", "session"],
  ];
  const ranges = [{}, { below: 1 }, { above: 1 }, { below: 9, above: 1 }];
  const statements: string[] = [];
  for (const fields of fieldSets)
    for (const order of ORDERS)
      for (const range of ranges)
        for (const limit of [1, 50])
          statements.push(eventCandidateSql(where(fields), order, range, limit));
  statements.push(eventsOfKindSql(1, false, true), eventsOfKindSql(1, true, true));
  statements.push(eventsOfKindSql(2, true, true));
  return statements;
}

describe("the statements this card adds search an index", () => {
  test("query plans on a store with HQ's row counts", () => {
    const { store, path } = hqStore();
    const db = new Database(path, { readonly: true });
    const plan = (sql: string) =>
      db
        .query(`EXPLAIN QUERY PLAN ${sql}`)
        .all()
        .map((r) => z.object({ detail: z.string() }).parse(r).detail)
        .join("; ");
    for (const sql of addedStatements()) {
      const p = plan(sql);
      expect([sql, p]).toEqual([sql, expect.stringContaining("SEARCH events USING")]);
      expect([sql, p]).toEqual([sql, expect.not.stringContaining("SCAN events")]);
    }
    expect(plan(eventsOfKindSql(1, false, true))).toContain("events_kind_at");
    expect(plan(MAX_EVENT_ID_SQL)).not.toContain("SCAN");
    expect(plan(TRACKER_CARD_ROW_SQL)).toContain(
      "SEARCH tracker_cards USING INDEX tracker_cards_linear",
    );
    db.close();
    store.close();
  });

  test("a newest read fetches 1 candidate within 5 ms among 10,000 other rows", () => {
    const { store, path } = open();
    const first = store.appendEvent("tick.error", { project: "hit", error: "a" });
    const rows: [string, string][] = [];
    for (let i = 0; i < 5_000; i++) rows.push(["tick.run", JSON.stringify({ project: "hit" })]);
    for (let i = 0; i < 5_000; i++)
      rows.push(["tick.error", JSON.stringify({ project: `other-${i}`, error: "b" })]);
    rawInsert(path, rows);
    const last = store.appendEvent("tick.error", { project: "hit", error: "c" });
    expect(store.eventWhere("tick.error", { project: "hit" }, "oldest")?.id).toBe(first);
    const before = eventReadCounts().methods.eventWhere ?? 0;
    let best = Infinity;
    for (let i = 0; i < 5; i++) {
      // hygiene-allow timing: the criterion bounds the wall time of one read.
      const start = performance.now();
      const got = store.eventWhere("tick.error", { project: "hit" }, "newest");
      // hygiene-allow timing: the criterion bounds the wall time of one read.
      best = Math.min(best, performance.now() - start);
      expect(got?.id).toBe(last);
    }
    expect((eventReadCounts().methods.eventWhere ?? 0) - before).toBe(5);
    expect(best).toBeLessThanOrEqual(5);
    store.close();
  });
});

/** Valid and invalid event rows, as SQLite could return them or worse. */
function generated(n: number): unknown[] {
  const bad: unknown[] = [
    { id: 1, at: 1, kind: "a.b", data: "{not json" },
    { id: 1, at: 1, kind: "A.b", data: "{}" },
    { id: 1, at: 1, kind: "a..b", data: "{}" },
    { id: 0, at: 1, kind: "a.b", data: "{}" },
    { id: -1, at: 1, kind: "a.b", data: "{}" },
    { id: 1.5, at: 1, kind: "a.b", data: "{}" },
    { id: 2 ** 53, at: 1, kind: "a.b", data: "{}" },
    { id: 1, at: -1, kind: "a.b", data: "{}" },
    { id: 1, at: 1, kind: "a.b", data: "{}", extra: 1 },
    { id: 1, at: 1, kind: "a.b" },
    { id: 1, at: 1, kind: "a.b", data: '{"__proto__":{"x":1}}' },
    { id: 1, at: 1, kind: "a.b", data: '{"a":{"__proto__":1}}' },
    { id: 1, at: 1, kind: "a.b", data: '{"a":1e400}' },
    { id: 1, at: 1, kind: "a.b", data: '{"a":[-1e400]}' },
    { id: 1, at: 1, kind: "a.b", data: "[1]" },
    { id: 1, at: 1, kind: "a.b", data: "null" },
    { id: 1, at: 1, kind: "a.b", data: "5" },
    { id: 1, at: 1, kind: "a.b", data: 5 },
    { id: "1", at: 1, kind: "a.b", data: "{}" },
    null,
    "row",
  ];
  const good = (i: number): unknown => ({
    id: i + 1,
    at: i * 7,
    kind: ["tick.run", "a", "a-b.c_d", "x9.y"][i % 4],
    data: JSON.stringify({
      i,
      s: `v${i}é`,
      n: i % 2 === 0 ? i / 3 : -i,
      b: i % 3 === 0,
      z: null,
      arr: [i, { deep: [`${i}`] }],
      constructor: i % 5 === 0 ? "c" : undefined,
    }),
  });
  const out: unknown[] = [];
  for (let i = 0; i < n; i++) out.push(i % 10 === 9 ? bad[i % bad.length] : good(i));
  return out;
}

/** The zod result of a parse, or its error message. */
function outcome(f: () => unknown): unknown {
  try {
    return { ok: f() };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

describe("event rows parse by hand with the result of the zod parse", () => {
  test("10,000 generated rows, one by one and in batches", () => {
    const rows = generated(10_000);
    for (const row of rows)
      expect(outcome(() => parseEventRow(row))).toEqual(outcome(() => EventRow.parse(row)));
    for (let i = 0; i < rows.length; i += 37) {
      const batch = rows.slice(i, i + 37);
      expect(outcome(() => parseEventRows(batch))).toEqual(
        outcome(() => z.array(EventRow).parse(batch)),
      );
    }
    const valid = rows.filter((_, i) => i % 10 !== 9);
    expect(parseEventRows(valid)).toEqual(z.array(EventRow).parse(valid));
  });

  test("each read method gives the zod result, or throws the zod error, on stored rows", () => {
    const badData = ["{not json", '{"__proto__":{"x":1}}', '{"a":1e400}', "[1]", "7"];
    for (const data of badData) {
      const { store, path } = open();
      store.appendEvent("tick.run", { project: "p", card: "A-1", session: "s", key: "k" });
      rawInsert(path, [["tick.run", data]]);
      const db = new Database(path, { readonly: true });
      const raw = db.query("SELECT id, at, kind, data FROM events ORDER BY id").all();
      const zod = outcome(() => z.array(EventRow).parse(raw));
      const newest = outcome(() => EventRow.parse(raw.at(-1)));
      db.close();
      const reads: [string, () => unknown, unknown][] = [
        ["listEvents", () => store.listEvents(), zod],
        ["eventsOfKind", () => store.eventsOfKind("tick.run"), zod],
        ["eventsOfKind since", () => store.eventsOfKind({ since: 0 }, "tick.run"), zod],
        ["newestEventOfKind", () => store.newestEventOfKind("tick.run"), newest],
      ];
      for (const [name, read, want] of reads) expect([name, outcome(read)]).toEqual([name, want]);
      // A key read whose value SQL matches exactly reads only the candidates of that value,
      // so it skips the bad row; one that reads the whole kind fails as the old read did.
      const good = EventRow.parse(raw[0]);
      expect(outcome(() => store.eventWhere("tick.run", { project: "p" }, "newest"))).toEqual({
        ok: good,
      });
      const whole = "error" in z.object({}).loose().parse(zod) ? zod : { ok: null };
      expect(outcome(() => store.eventWhere("tick.run", { project: "\ud800" }, "newest"))).toEqual(
        whole,
      );
      store.close();
    }
  });

  test("a key read whose candidate is not a valid event throws the zod error of its rows", () => {
    const fields = '"project":"p","card":"A-1","session":"s","key":"k"';
    for (const bad of ['"a":1e400', '"__proto__":{"x":1}', '"n":{"__proto__":1}']) {
      const { store, path } = open();
      store.appendEvent("tick.run", { project: "p", card: "A-1", session: "s", key: "k" });
      rawInsert(path, [["tick.run", `{${fields},${bad}}`]]);
      const db = new Database(path, { readonly: true });
      const raw = db.query("SELECT id, at, kind, data FROM events ORDER BY id").all();
      db.close();
      // Each read fetches its rows in its own order; zod over those rows is the old path.
      const zod = (rows: unknown[], shape: (e: EventRow[]) => unknown) =>
        outcome(() => shape(z.array(EventRow).parse(rows)));
      const all = (e: EventRow[]) => e;
      const newestOnly = zod(raw.slice(-1), (e) => e[0]);
      // A `__proto__` key fails the hand check and passes zod: the read falls back to zod and
      // returns its rows. `1e400` fails both: the read throws the zod error.
      const invalid = "error" in z.object({}).loose().parse(newestOnly);
      expect([bad, invalid]).toEqual([bad, bad.includes("1e400")]);
      const reads: [string, () => unknown, unknown][] = [
        ["eventWhere", () => store.eventWhere("tick.run", { project: "p" }, "newest"), newestOnly],
        [
          "eventExists",
          () => store.eventExists("tick.run", { session: "s" }),
          zod(raw.slice(-1), (e) => e.length > 0),
        ],
        [
          "eachEventNewestFirst",
          () => walk(store, ["tick.run"], { project: "p" }),
          zod(raw.toReversed(), (e) => e.map((x) => x.id)),
        ],
        ["eventsWithKey", () => store.eventsWithKey("tick.run", "k"), zod(raw, all)],
        ["cardEvents", () => store.cardEvents("A-1"), zod(raw, all)],
        ["sessionEvents", () => store.sessionEvents("s"), zod(raw, all)],
      ];
      for (const [name, read, want] of reads) expect([name, outcome(read)]).toEqual([name, want]);
      store.close();
    }
  });

  test("1,000 valid rows read through each method make no zod call", () => {
    const { store, path } = open();
    const rows: [string, string][] = [];
    for (let i = 0; i < 1_000; i++)
      rows.push([
        "tick.run",
        JSON.stringify({ project: "p", card: "A-1", session: "s", key: "k", message: 1, i }),
      ]);
    rawInsert(path, rows);
    store.appendEvent("tl.wake-act", { key: "k" });
    store.appendEvent("card.parked", { card: "A-1", project: "p" });
    const many = spyOn(eventRowZod, "parse");
    const one = spyOn(eventRowZod, "parseOne");
    const zodRows = eventRowZod.rows;
    const reads: [string, () => unknown][] = [
      ["listEvents", () => store.listEvents()],
      ["eventsOfKind", () => store.eventsOfKind("tick.run")],
      ["eventsOfKind since", () => store.eventsOfKind({ since: 0, after: 1 }, "tick.run")],
      ["eventsWithKey", () => store.eventsWithKey("tick.run", "k")],
      ["newestEventOfKind", () => store.newestEventOfKind("tick.run")],
      ["latestParkEvent", () => store.latestParkEvent("A-1", "p")],
      ["cardEvents", () => store.cardEvents("A-1")],
      ["cardEventsOfKind", () => store.cardEventsOfKind("A-1", "tick.run")],
      ["sessionEvents", () => store.sessionEvents("s")],
      ["eventWhere", () => store.eventWhere("tick.run", { project: "p" }, "oldest")],
      ["eventExists", () => store.eventExists("tick.run", { message: 1 })],
      ["eachEventNewestFirst", () => walk(store, ["tick.run"], { card: "A-1" })],
    ];
    for (const [name, read] of reads) {
      read();
      expect([name, many.mock.calls.length, one.mock.calls.length]).toEqual([name, 0, 0]);
    }
    expect(walk(store, ["tick.run"], { card: "A-1" })).toHaveLength(1_000);
    expect(eventRowZod.rows).toBe(zodRows);
    many.mockRestore();
    one.mockRestore();
    store.close();
  });
});

const card = (connection: string, id: string, state: string): TrackerCardRow => ({
  connection,
  linear_id: LinearId.parse(id),
  title: "t",
  state_id: "s",
  state_name: state,
  url: "u",
  refreshed_at: 1,
});

let seq = 0;
function session(over: Partial<NewSession>): NewSession {
  seq++;
  return {
    session_id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
    name: `eng:A-${seq}`,
    role: "engineer",
    card_id: `A-${seq}`,
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: `h${seq}`,
    cwd: "/w",
    status: "running",
    started_at: seq,
    ...over,
  };
}

describe("one tracker card and the live sessions", () => {
  test("readCardState reads the card's own stage", () => {
    const { store } = open();
    store.setCardStage("A-1", "todo", "done", "seed");
    store.setCardStage("A-2", "todo", "in_progress", "seed");
    store.setCardStage("A-5", "todo", "canceled", "seed");
    // A done record with no stage row does not close a card: no row reads as `todo`.
    store.appendEvent("card.done", { card: "A-3", session: "s" });
    const expected: [string, string, string[]][] = [
      ["A-1", "over", []],
      ["A-2", "open", []],
      ["A-3", "open", []],
      ["A-4", "open", []],
      ["A-5", "over", []],
    ];
    for (const [id, state, warnings] of expected) {
      const got: string[] = [];
      expect([id, readCardState(id, { store }, got)]).toEqual([id, state]);
      expect(got).toEqual(warnings);
    }
    store.close();
  });

  test("a pass over 3 sessions makes no listTrackerCards call", () => {
    const { store } = open();
    const rows = [1, 2, 3].map(() => session({}));
    for (const r of rows) {
      store.insertSession(r);
      store.upsertTrackerCard(card("c", r.card_id ?? "", "In Progress"));
    }
    const all = spyOn(store, "listTrackerCards");
    const reads = newCardReads();
    const life = { store, clock: new FakeClock(NOW) };
    for (const r of store.listSessions()) expect(engineerCardHolds(r, life, reads, [])).toBe(false);
    expect(all).not.toHaveBeenCalled();
    all.mockRestore();
    store.close();
  });

  test("liveSessions equals listSessions without the gone rows, in order", () => {
    const { store } = open();
    const rows = [
      session({ started_at: 50 }),
      session({ started_at: 10 }),
      session({ started_at: 10 }),
      session({ started_at: 30 }),
      session({ started_at: 20, status: "waiting-in-hook" }),
    ];
    for (const r of rows) store.insertSession(r);
    store.recordSessionExit(rows[1]?.session_id ?? "", "done");
    store.recordSessionExit(rows[3]?.session_id ?? "", null);
    expect(store.liveSessions()).toEqual(store.listSessions().filter((r) => r.status !== "gone"));
    expect(store.liveSessions()).toHaveLength(3);
    store.close();
  });
});
