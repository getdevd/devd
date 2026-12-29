import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import * as storeModule from "../../../src/core/store.ts";
import {
  type FollowupRow,
  LATEST_SCHEMA_VERSION,
  MIGRATIONS,
  Store,
} from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Read through the module so a run against code without the export still loads this file.
const STALE_FILING_MS = storeModule.STALE_FILING_MS;

function store(path: string, clock = new FakeClock(5_000)) {
  const res = Store.open(path, clock);
  if (!res.ok) throw new Error(res.error.kind);
  expect(res.value.claimFollowup).toBeFunction();
  return res.value;
}

function at18(path: string, sql: string[]) {
  const db = new Database(path, { create: true, strict: true });
  db.run("PRAGMA synchronous = OFF");
  for (const m of MIGRATIONS.filter((m) => m.version <= 18)) db.run(m.sql);
  db.run("PRAGMA user_version = 18");
  for (const q of sql) db.run(q);
  db.close();
}

function rows(path: string) {
  const db = new Database(path, { strict: true });
  const r = db.query("SELECT * FROM followups ORDER BY id").all();
  db.close();
  return r;
}

const INSERT = (cols: string, vals: string) =>
  `INSERT INTO followups (card_id, connection, text, status, added_at${cols}) VALUES ('A-1','one','x',${vals})`;

describe("followups in the store", () => {
  test("add then list gives an open row stamped by the clock; filters narrow it", () => {
    const s = store(join(tempDir(), "d.db"));
    const a = s.addFollowup("one", "A-1", "clean up");
    const b = s.addFollowup("one", "A-2", "check later");
    s.dropFollowup("one", b, "no need");
    expect(s.listFollowups({ connection: "one" })[0]).toEqual({
      id: a,
      card_id: "A-1",
      connection: "one",
      text: "clean up",
      status: "open",
      filed_card: null,
      drop_reason: null,
      added_at: 5_000,
      closed_at: null,
      claim_token: null,
      filing_started_at: null,
    });
    expect(s.listFollowups({ connection: "one", card: "A-2" }).map((r) => r.id)).toEqual([b]);
    expect(s.listFollowups({ connection: "one", openOnly: true }).map((r) => r.id)).toEqual([a]);
    s.close();
  });

  test("drop changes only an open row of its own connection, once", () => {
    const clock = new FakeClock(5_000);
    const s = store(join(tempDir(), "d.db"), clock);
    const a = s.addFollowup("one", "A-1", "x");
    clock.advance(1_000);
    expect(s.dropFollowup("two", a, "r")).toEqual({ kind: "not-found" });
    expect(s.listFollowups({ connection: "one" })[0]).toMatchObject({
      status: "open",
      closed_at: null,
      claim_token: null,
      filing_started_at: null,
    });
    expect(s.dropFollowup("one", a, "r")).toEqual({ kind: "dropped" });
    const dropped: FollowupRow = {
      id: a,
      card_id: "A-1",
      connection: "one",
      text: "x",
      status: "dropped",
      filed_card: null,
      drop_reason: "r",
      added_at: 5_000,
      closed_at: 6_000,
      claim_token: null,
      filing_started_at: null,
    };
    expect(s.listFollowups({ connection: "one" })).toEqual([dropped]);
    clock.advance(1_000);
    expect(s.dropFollowup("one", a, "again")).toEqual({ kind: "not-open", status: "dropped" });
    expect(s.listFollowups({ connection: "one" })).toEqual([dropped]);
    s.close();
  });

  test("migration 16 applies on a version 15 database and keeps rows; version 16 opens unchanged", () => {
    const path = join(tempDir(), "d.db");
    const db = new Database(path, { create: true, strict: true });
    db.run("PRAGMA synchronous = OFF");
    for (const m of MIGRATIONS.filter((m) => m.version <= 15)) db.run(m.sql);
    db.run("PRAGMA user_version = 15");
    db.run("INSERT INTO card_texts VALUES ('A-1','one','a title','a description',77)");
    db.close();
    const s = store(path);
    expect(s.schemaVersion()).toBe(LATEST_SCHEMA_VERSION);
    expect(s.getCardText("A-1", "one")).toMatchObject({
      card_id: "A-1",
      connection: "one",
      title: "a title",
      description: "a description",
      saved_at: 77,
    });
    expect(s.addFollowup("one", "A-1", "x")).toBe(1);
    s.close();
    const again = store(path);
    expect(again.schemaVersion()).toBe(LATEST_SCHEMA_VERSION);
    expect(again.listFollowups({ connection: "one" })).toEqual([
      {
        id: 1,
        card_id: "A-1",
        connection: "one",
        text: "x",
        status: "open",
        filed_card: null,
        drop_reason: null,
        added_at: 5_000,
        closed_at: null,
        claim_token: null,
        filing_started_at: null,
      },
    ]);
    again.close();
  });

  test("migration 19 keeps rows and ids and the id sequence", () => {
    const path = join(tempDir(), "d.db");
    at18(path, [
      "INSERT INTO followups VALUES (1,'A-1','one','a','open',NULL,NULL,10,NULL)",
      "INSERT INTO followups VALUES (2,'A-2','one','b','dropped',NULL,'why',11,12)",
      "INSERT INTO followups VALUES (3,'A-3','two','c','filed','A-9',NULL,13,14)",
    ]);
    const s = store(path);
    expect(s.schemaVersion()).toBe(LATEST_SCHEMA_VERSION);
    s.close();
    expect(rows(path)).toEqual([
      {
        id: 1,
        card_id: "A-1",
        connection: "one",
        text: "a",
        status: "open",
        filed_card: null,
        drop_reason: null,
        added_at: 10,
        closed_at: null,
        claim_token: null,
        filing_started_at: null,
        request_id: null,
      },
      {
        id: 2,
        card_id: "A-2",
        connection: "one",
        text: "b",
        status: "dropped",
        filed_card: null,
        drop_reason: "why",
        added_at: 11,
        closed_at: 12,
        claim_token: null,
        filing_started_at: null,
        request_id: null,
      },
      {
        id: 3,
        card_id: "A-3",
        connection: "two",
        text: "c",
        status: "filed",
        filed_card: "A-9",
        drop_reason: null,
        added_at: 13,
        closed_at: 14,
        claim_token: null,
        filing_started_at: null,
        request_id: null,
      },
    ]);
    const again = store(path);
    expect(again.schemaVersion()).toBe(LATEST_SCHEMA_VERSION);
    expect(again.listFollowups({ connection: "one" })).toHaveLength(2);
    again.close();
    expect(rows(path)).toHaveLength(3);

    const gap = join(tempDir(), "g.db");
    at18(gap, [
      INSERT("", "'open',1"),
      INSERT("", "'open',1"),
      INSERT("", "'open',1"),
      "DELETE FROM followups WHERE id = 3",
    ]);
    const g = store(gap);
    expect(g.addFollowup("one", "A-1", "y")).toBe(4);
    g.close();

    const empty = join(tempDir(), "e.db");
    at18(empty, []);
    const e = store(empty);
    expect(e.addFollowup("one", "A-1", "y")).toBe(1);
    e.close();
  });

  test("the table CHECKs tie the filing status to a token and a start time", () => {
    const path = join(tempDir(), "d.db");
    store(path).close();
    const db = new Database(path, { strict: true });
    const bad = (cols: string, vals: string) => () => db.run(INSERT(cols, vals));
    expect(bad(", claim_token", "'filing',1,NULL")).toThrow();
    expect(bad("", "'bogus',1")).toThrow();
    expect(bad(", claim_token, filing_started_at", "'filing',1,'t',5")).not.toThrow();
    expect(bad(", claim_token", "'filing',1,'t'")).toThrow();
    expect(bad(", filing_started_at", "'filing',1,5")).toThrow();
    expect(bad(", claim_token", "'open',1,'t'")).toThrow();
    expect(bad(", filing_started_at", "'open',1,5")).toThrow();
    expect(bad(", claim_token, filing_started_at", "'open',1,'t',5")).toThrow();
    db.close();
  });

  test("a plain claim sets filing once; another connection cannot see the row", () => {
    const clock = new FakeClock(5_000);
    const s = store(join(tempDir(), "d.db"), clock);
    const id = s.addFollowup("one", "A-1", "x");
    const c = s.claimFollowup("one", id, false);
    if (!c.ok) throw new Error("claim refused");
    expect(c.token).toHaveLength(36);
    expect(c.row).toMatchObject({
      status: "filing",
      claim_token: c.token,
      filing_started_at: 5_000,
    });
    clock.advance(3_000);
    expect(s.claimFollowup("one", id, false)).toEqual({
      ok: false,
      refusal: { kind: "filing-fresh", age_seconds: 3 },
    });
    const before = s.listFollowups({ connection: "one" });
    expect(before[0]?.claim_token).toBe(c.token);
    expect(s.claimFollowup("two", id, false)).toEqual({
      ok: false,
      refusal: { kind: "not-found" },
    });
    expect(s.listFollowups({ connection: "one" })).toEqual(before);
    s.close();
  });

  test("two stores on one file: the second is refused until the first releases", () => {
    const path = join(tempDir(), "d.db");
    const a = store(path);
    const b = store(path);
    const id = a.addFollowup("one", "A-1", "x");
    const first = a.claimFollowup("one", id, false);
    if (!first.ok) throw new Error("claim refused");
    expect(b.claimFollowup("one", id, false)).toMatchObject({
      ok: false,
      refusal: { kind: "filing-fresh" },
    });
    expect(a.releaseFiling("one", id, first.token)).toBe(true);
    const second = b.claimFollowup("one", id, false);
    expect(second.ok).toBe(true);
    expect(a.finishFiling("one", id, first.token, "A-9")).toBe(false);
    a.close();
    b.close();
  });

  test("the stale limit is 600000 ms", () => {
    expect(STALE_FILING_MS).toBe(600_000);
  });

  test("a claim is stale only after more than 10 minutes", () => {
    const clock = new FakeClock(1_000_000);
    const s = store(join(tempDir(), "d.db"), clock);
    const id = s.addFollowup("one", "A-1", "x");
    const first = s.claimFollowup("one", id, false);
    if (!first.ok) throw new Error("claim refused");
    clock.advance(600_000);
    expect(s.claimFollowup("one", id, false)).toMatchObject({ refusal: { kind: "filing-fresh" } });
    expect(s.claimFollowup("one", id, true)).toMatchObject({ refusal: { kind: "filing-fresh" } });
    clock.advance(1);
    expect(s.claimFollowup("one", id, false)).toMatchObject({ refusal: { kind: "filing-stale" } });
    const taken = s.claimFollowup("one", id, true);
    if (!taken.ok) throw new Error("takeover refused");
    expect(taken.token).not.toBe(first.token);
    expect(taken.row.filing_started_at).toBe(1_600_001);
    s.close();
  });

  test("finish and release need the current token and the claiming connection", () => {
    const clock = new FakeClock(1_000);
    const s = store(join(tempDir(), "d.db"), clock);
    const id = s.addFollowup("one", "A-1", "x");
    const old = s.claimFollowup("one", id, false);
    if (!old.ok) throw new Error("claim refused");
    const claimed = s.listFollowups({ connection: "one" });
    expect(s.finishFiling("two", id, old.token, "A-9")).toBe(false);
    expect(s.releaseFiling("two", id, old.token)).toBe(false);
    expect(s.finishFiling("one", id, "wrong", "A-9")).toBe(false);
    expect(s.listFollowups({ connection: "one" })).toEqual(claimed);

    clock.advance(600_001);
    const fresh = s.claimFollowup("one", id, true);
    if (!fresh.ok) throw new Error("takeover refused");
    expect(s.finishFiling("one", id, old.token, "A-9")).toBe(false);
    expect(s.releaseFiling("one", id, old.token)).toBe(false);
    expect(s.listFollowups({ connection: "one" })[0]).toMatchObject({
      status: "filing",
      claim_token: fresh.token,
    });
    expect(s.finishFiling("one", id, fresh.token, "A-9")).toBe(true);
    expect(s.listFollowups({ connection: "one" })[0]).toMatchObject({
      status: "filed",
      filed_card: "A-9",
      closed_at: 601_001,
      claim_token: null,
      filing_started_at: null,
    });

    const id2 = s.addFollowup("one", "A-1", "y");
    const c2 = s.claimFollowup("one", id2, false);
    if (!c2.ok) throw new Error("claim refused");
    expect(s.releaseFiling("one", id2, c2.token)).toBe(true);
    expect(s.listFollowups({ connection: "one" })[1]).toMatchObject({
      status: "open",
      claim_token: null,
      filing_started_at: null,
    });
    s.close();
  });

  test("a claim on a filed or dropped row is refused and changes nothing", () => {
    const s = store(join(tempDir(), "d.db"));
    const f = s.addFollowup("one", "A-1", "x");
    const c = s.claimFollowup("one", f, false);
    if (!c.ok) throw new Error("claim refused");
    s.finishFiling("one", f, c.token, "A-9");
    const d = s.addFollowup("one", "A-1", "y");
    s.dropFollowup("one", d, "no");
    const before = s.listFollowups({ connection: "one" });
    for (const again of [false, true]) {
      expect(s.claimFollowup("one", f, again)).toEqual({
        ok: false,
        refusal: { kind: "filed", filed_card: "A-9" },
      });
      expect(s.claimFollowup("one", d, again)).toEqual({ ok: false, refusal: { kind: "dropped" } });
    }
    expect(s.listFollowups({ connection: "one" })).toEqual(before);
    s.close();
  });

  test("drop refuses a fresh filing row and drops a stale one", () => {
    const clock = new FakeClock(1_000);
    const s = store(join(tempDir(), "d.db"), clock);
    const id = s.addFollowup("one", "A-1", "x");
    s.claimFollowup("one", id, false);
    const before = s.listFollowups({ connection: "one" });
    expect(s.dropFollowup("two", id, "r")).toEqual({ kind: "not-found" });
    clock.advance(600_000);
    const res = s.dropFollowup("one", id, "r");
    expect(res.kind).toBe("being-filed");
    expect(res.kind === "being-filed" && res.message).toContain("is being filed");
    expect(s.listFollowups({ connection: "one" })).toEqual(before);
    clock.advance(1);
    expect(s.dropFollowup("one", id, "gone")).toEqual({ kind: "dropped" });
    expect(s.listFollowups({ connection: "one" })[0]).toMatchObject({
      status: "dropped",
      drop_reason: "gone",
      closed_at: 601_001,
      claim_token: null,
      filing_started_at: null,
    });
    const after = s.listFollowups({ connection: "one" });
    clock.advance(5);
    expect(s.dropFollowup("one", id, "again")).toEqual({ kind: "not-open", status: "dropped" });
    expect(s.listFollowups({ connection: "one" })).toEqual(after);

    const f = s.addFollowup("one", "A-1", "y");
    const c = s.claimFollowup("one", f, false);
    if (!c.ok) throw new Error("claim refused");
    s.finishFiling("one", f, c.token, "A-9");
    expect(s.dropFollowup("one", f, "r")).toEqual({ kind: "not-open", status: "filed" });
    s.close();
  });
});
