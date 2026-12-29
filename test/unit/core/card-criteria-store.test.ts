import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MIGRATIONS, Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const OLD_FORM = "## Acceptance criteria\n\n1. [unit] works\n";
const GOOD =
  "## Acceptance criteria\n\nC1 | kind: unit | assert: a\nC2 | kind: post-deploy | actor: verifier | host: hq | tools: browser | run: `bun test x` | output: \\~/p/a.txt | assert: b\n  more\n";

function open(path = join(tempDir(), "d.db")) {
  const res = Store.open(path, new FakeClock(1_000));
  if (!res.ok) throw new Error(res.error.kind);
  return { store: res.value, path };
}

const save = (s: Store, description: string, connection = "c", card = "A-1", at = 1) =>
  s.saveCardText({ card_id: card, connection, title: "t", description, saved_at: at });

const rowsOf = (path: string) => {
  const db = new Database(path, { readonly: true });
  const rows = db.query("SELECT * FROM card_criteria ORDER BY card_id, connection, n").all();
  db.close();
  return rows;
};

describe("saveCardText keeps the criteria with the text", () => {
  test("a valid text writes the rows equal to the records and no error", () => {
    const { store, path } = open();
    save(store, GOOD);
    const stored = store.criteriaOf("A-1");
    expect(stored.status).toBe("records");
    if (stored.status !== "records") return;
    expect(stored.records).toEqual([
      {
        n: 1,
        kind: "unit",
        actor: null,
        host: null,
        repo: null,
        tools: [],
        run: [],
        output: null,
        assert: "a",
      },
      {
        n: 2,
        kind: "post-deploy",
        actor: "verifier",
        host: "hq",
        repo: null,
        tools: ["browser"],
        run: ["bun test x"],
        output: "~/p/a.txt",
        assert: "b\nmore",
      },
    ]);
    store.close();
    expect(rowsOf(path)).toHaveLength(2);
    const db = new Database(path, { readonly: true });
    expect(db.query("SELECT criteria_error FROM card_texts").get()).toEqual({
      criteria_error: null,
    });
    db.close();
  });

  test("an invalid text writes no rows and the reason", () => {
    const { store, path } = open();
    save(store, OLD_FORM);
    const stored = store.criteriaOf("A-1");
    expect(stored).toEqual({
      status: "error",
      reason: expect.stringContaining("malformed criterion record, line 3: not a criterion record"),
    });
    store.close();
    expect(rowsOf(path)).toEqual([]);
  });

  test("a different text of the same card and connection replaces the old rows; another connection stays", () => {
    const { store } = open();
    save(store, GOOD, "one", "A-1", 1);
    save(store, "## Acceptance criteria\n\nC1 | kind: unit | assert: only\n", "two", "A-1", 2);
    // `two` saved last, so it is the card's text.
    expect(store.criteriaOf("A-1")).toMatchObject({ status: "records" });
    save(store, "## Acceptance criteria\n\nC1 | kind: pre-merge | assert: new\n", "two", "A-1", 3);
    const latest = store.criteriaOf("A-1");
    expect(latest.status === "records" && latest.records.map((r) => r.assert)).toEqual(["new"]);
    save(store, GOOD, "one", "A-1", 4);
    const one = store.criteriaOf("A-1");
    expect(one.status === "records" && one.records).toHaveLength(2);
    store.close();
  });

  test("a card with no saved text is not an empty list", () => {
    const { store } = open();
    expect(store.criteriaOf("A-9")).toEqual({ status: "no-text" });
    save(store, "## Goal\n\ng\n");
    expect(store.criteriaOf("A-1")).toEqual({ status: "records", records: [] });
    store.close();
  });
});

describe("the migration", () => {
  test("a store before it reads every old text again: the old form gets a reason, a record text gets rows", () => {
    const path = join(tempDir(), "d.db");
    // The store just before migration 129, which reads every stored text again.
    const before = 128;
    const db = new Database(path, { create: true, strict: true });
    db.run("BEGIN");
    for (const m of MIGRATIONS.filter((m) => m.version <= before)) {
      db.run(m.sql);
      m.after?.(db, 1, undefined);
    }
    db.run("COMMIT");
    db.run(`PRAGMA user_version = ${before}`);
    const ins = db.query(
      "INSERT INTO card_texts (card_id, connection, title, description, saved_at) VALUES (?, 'c', 't', ?, 1)",
    );
    ins.run("A-1", OLD_FORM);
    ins.run("A-2", "## Acceptance criteria\n\nC1 | kind: unit | assert: a\n");
    db.close();
    const { store } = open(path);
    expect(store.criteriaOf("A-1")).toMatchObject({ status: "error" });
    const two = store.criteriaOf("A-2");
    expect(two.status === "records" && two.records).toHaveLength(1);
    store.close();
  });
});
