import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

// A dynamic import, so a build without the module fails by assertion, not by a load error.
const cardStateModule = await import("../../../src/core/card-state.ts").catch(() => undefined);
const advance: typeof import("../../../src/core/card-state.ts").advance = (...args) => {
  if (!cardStateModule) throw new Error("card-state module missing");
  return cardStateModule.advance(...args);
};

beforeEach(() => {
  expect(cardStateModule).toBeDefined();
  expect(typeof Store.prototype.cardState).toBe("function");
});

const sha = (t: string) => createHash("sha256").update(t).digest("hex");

function open(path = join(tempDir(), "d.db")) {
  const res = Store.open(path, new FakeClock(1_000));
  if (!res.ok) throw new Error(res.error.kind);
  return { store: res.value, path };
}

const save = (s: Store, description: string, card = "A-1") =>
  s.saveCardText({ card_id: card, connection: "c", title: "t", description, saved_at: 1 });

const logOf = (path: string, card = "A-1") => {
  const db = new Database(path, { readonly: true });
  const rows = db
    .query("SELECT * FROM state_log WHERE entity = 'card' AND key = $card ORDER BY seq")
    .all({ card });
  db.close();
  return rows;
};

const place = (s: Store, card = "A-1") => {
  const row = s.cardState(card);
  return row === null ? null : `${row.state}/${row.substate}`;
};

describe("the migration backfills card_state from the old review rows", () => {
  test("each old admission form gives a state; the table is new on the previous version", () => {
    const { store, path } = open();
    store.close();
    // Back to the previous version: no table, and the data of that version.
    const old = new Database(path, { strict: true });
    old.run("DROP TABLE card_state");
    old.run("DROP TABLE state_log");
    // The design-snapshot migration comes after it, so it is taken back too.
    old.run("DROP TABLE design_snapshots");
    for (const table of ["spec_reviews", "pmv_verdicts"]) {
      old.run(`ALTER TABLE ${table} DROP COLUMN design_sha256`);
      old.run(`ALTER TABLE ${table} DROP COLUMN design_updated_at`);
    }
    old.run("PRAGMA user_version = 134");
    expect(
      old.query("SELECT name FROM sqlite_master WHERE name = 'card_state'").all(),
    ).toHaveLength(0);
    const text = (card: string, description: string) =>
      old
        .query(
          "INSERT INTO card_texts (card_id, connection, title, description, saved_at) VALUES ($card, 'c', 't', $d, 5)",
        )
        .run({ card, d: description });
    const rev = (card: string, draft: string | null, hash: string, verdict: string) =>
      old
        .query(
          `INSERT INTO spec_reviews (card_id, round, verdict, reply, draft_sha256, draft, at)
           VALUES ($card, 1, $verdict, 'r', $hash, $draft, 1)`,
        )
        .run({ card, verdict, hash, draft });
    // The text differs from the PASS draft only by blank lines around a heading.
    text("N-1", "## Goal\n\nbody\n");
    rev("N-1", "## Goal\nbody", "x", "PASS");
    // A FAIL of the same text.
    text("F-1", "same");
    rev("F-1", "same", sha("same"), "FAIL");
    // No review.
    text("U-1", "none");
    // A PASS of other text.
    text("O-1", "now");
    rev("O-1", "before", sha("before"), "PASS");
    old
      .query("INSERT INTO events (at, kind, data) VALUES (1, 'card.text-rev', $d)")
      .run({ d: JSON.stringify({ card: "N-1", hash: "h", rev: 4 }) });
    old.close();

    const again = open(path).store;
    const n = again.cardState("N-1");
    expect(`${n?.state}/${n?.substate}`).toBe("ready/queued");
    expect(n?.text_rev).toBe(4);
    expect(n?.spec_rev).toBe(4);
    expect(place(again, "F-1")).toBe("draft/spec-failed");
    expect(again.cardState("F-1")?.spec_rev).toBeNull();
    const u = again.cardState("U-1");
    expect(`${u?.state}/${u?.substate}`).toBe("draft/unreviewed");
    expect(u?.spec_rev).toBeNull();
    expect(u?.text_rev).toBe(1);
    expect(place(again, "O-1")).toBe("draft/unreviewed");
    expect(again.specPassed("N-1")).toBe(true);
    expect(again.specPassed("O-1")).toBe(false);
    again.close();
    expect(logOf(path, "N-1")).toMatchObject([{ cause: "backfill", from_state: null }]);
  });
});

describe("advance", () => {
  test("a stale seq writes nothing and returns the row; a listed change writes one log row", () => {
    const { store, path } = open();
    save(store, "one");
    const row = store.cardState("A-1");
    expect(row?.seq).toBe(1);
    expect(logOf(path)).toHaveLength(1);
    store.applySpecVerdict("A-1", 1, "PASS");
    expect(store.cardState("A-1")?.seq).toBe(2);
    expect(logOf(path)).toHaveLength(2);
    store.close();

    const db = new Database(path, { strict: true });
    const stale = advance(
      db,
      9,
      "card",
      "A-1",
      1,
      { state: "draft", substate: "spec-failed" },
      "stale",
    );
    expect(stale.applied).toBe(false);
    expect(stale.row.seq).toBe(2);
    expect(stale.row.state).toBe("ready");
    const now = advance(
      db,
      9,
      "card",
      "A-1",
      2,
      { state: "draft", substate: "spec-failed" },
      "decision",
    );
    expect(now.applied).toBe(true);
    expect(now.row.seq).toBe(3);
    const log = db.query("SELECT * FROM state_log WHERE key = 'A-1' ORDER BY seq").all();
    expect(log).toHaveLength(3);
    expect(log.at(-1)).toMatchObject({
      from_state: "ready",
      from_substate: "queued",
      to_state: "draft",
      to_substate: "spec-failed",
      cause: "decision",
      seq: 3,
    });
    // A change that the table does not list throws and writes nothing.
    expect(() =>
      advance(db, 9, "card", "A-1", 3, { state: "ready", substate: "queued" }, "x", {
        spec_rev: 1,
      }),
    ).not.toThrow();
    expect(() =>
      advance(db, 9, "card", "A-1", 4, { state: "ready", substate: "queued" }, "again"),
    ).toThrow();
    expect(db.query("SELECT * FROM state_log WHERE key = 'A-1'").all()).toHaveLength(4);
    expect(db.query<{ seq: number }, []>("SELECT seq FROM card_state").get()?.seq).toBe(4);
    db.close();
  });

  test("a throw after saveCardText rolls the text, the row and the log back together", () => {
    const { store, path } = open();
    expect(() =>
      store.atomically(() => {
        save(store, "one");
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(store.cardState("A-1")).toBeNull();
    expect(store.latestCardText("A-1")).toBeNull();
    store.close();
    expect(logOf(path)).toHaveLength(0);
  });
});

describe("the two handlers", () => {
  test("a changed text raises text_rev by 1 and keeps spec_rev; the same text writes nothing", () => {
    const { store, path } = open();
    save(store, "one");
    expect(store.cardState("A-1")).toMatchObject({ text_rev: 1, spec_rev: null, seq: 1 });
    store.applySpecVerdict("A-1", 1, "PASS");
    expect(place(store)).toBe("ready/queued");
    save(store, "two");
    expect(place(store)).toBe("draft/unreviewed");
    expect(store.cardState("A-1")).toMatchObject({ text_rev: 2, spec_rev: 1 });
    const before = logOf(path).length;
    save(store, "two");
    expect(logOf(path)).toHaveLength(before);
    expect(store.cardState("A-1")?.text_rev).toBe(2);
    store.close();
  });

  test("a PASS read at revision 3 while the text moved to 4 changes nothing", () => {
    const { store } = open();
    for (const t of ["a", "b", "c"]) save(store, t);
    expect(store.cardState("A-1")?.text_rev).toBe(3);
    save(store, "d");
    expect(store.cardState("A-1")?.text_rev).toBe(4);
    expect(store.applySpecVerdict("A-1", 3, "PASS")).toBe(false);
    expect(place(store)).toBe("draft/unreviewed");
    expect(store.cardState("A-1")?.spec_rev).toBeNull();
    expect(store.specPassed("A-1")).toBe(false);
    store.close();
  });

  test("a FAIL on the current revision gives spec-failed; a later edit gives unreviewed", () => {
    const { store } = open();
    save(store, "a");
    expect(store.applySpecVerdict("A-1", 1, "FAIL")).toBe(true);
    expect(place(store)).toBe("draft/spec-failed");
    save(store, "b");
    expect(place(store)).toBe("draft/unreviewed");
    store.close();
  });

  test("a split or scope decision clears the pass; a waive opens a failed text for review", () => {
    const { store } = open();
    save(store, "a");
    store.applySpecVerdict("A-1", 1, "PASS");
    expect(store.applySpecDecision("A-1", "waive")).toBe(false);
    expect(place(store)).toBe("ready/queued");
    expect(store.applySpecDecision("A-1", "split")).toBe(true);
    expect(place(store)).toBe("draft/spec-failed");
    expect(store.cardState("A-1")?.spec_rev).toBeNull();
    expect(store.applySpecDecision("A-1", "waive")).toBe(true);
    expect(place(store)).toBe("draft/unreviewed");
    store.close();
  });
});

describe("the design document", () => {
  test("its SQL block equals the tables of the migrated store", () => {
    const doc = readFileSync("test/fixtures/card-state/two-level-card-state.md", "utf8");
    const at = doc.indexOf("## Two-level card state");
    expect(at).toBeGreaterThan(-1);
    const rest = doc.slice(at);
    const next = rest.indexOf("\n## ", 5);
    const section = next === -1 ? rest : rest.slice(0, next);
    const block = /```sql\n([\s\S]*?)```/.exec(section)?.[1];
    expect(block).toBeDefined();
    const fromDoc = new Database(":memory:", { strict: true });
    fromDoc.run(block ?? "");
    const { store, path } = open();
    store.close();
    const real = new Database(path, { readonly: true });
    const shape = (db: Database, table: string) => ({
      columns: db
        .query(`SELECT name, type, "notnull", pk FROM pragma_table_info('${table}')`)
        .all(),
      sql: (
        db.query<{ sql: string }, []>(`SELECT sql FROM sqlite_master WHERE name = '${table}'`).get()
          ?.sql ?? ""
      ).replace(/\s+/g, " "),
    });
    for (const table of ["card_state", "state_log"])
      expect(shape(fromDoc, table)).toEqual(shape(real, table));
    real.close();
    fromDoc.close();
    // The return-state fields of the later card are listed apart from that block.
    expect(block).not.toContain("return_state");
    expect(section).toContain("return_state");
  });
});
