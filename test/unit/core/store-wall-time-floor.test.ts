import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { MIGRATIONS, Store } from "../../../src/core/store.ts";
import { removeTempDirs, tempDir } from "../../helpers/tmp.ts";

afterEach(removeTempDirs);

function open(path: string): Store {
  const opened = Store.open(path, new FakeClock(1000));
  if (!opened.ok) throw new Error("store");
  return opened.value;
}

const blank = {
  repo: "r",
  card_class: null,
  merge_time: null,
  wall_time_ms: null,
  input_tokens: null,
  cache_read_tokens: null,
  cache_creation_tokens: null,
  output_tokens: null,
};

describe("wall time of a landing", () => {
  test("is the difference, zero, or null when it would be negative or unknown", () => {
    const store = open(join(tempDir(), "devd.db"));
    const cases = [
      { id: "W-1", spawn: 1000, merge: 5000, want: 4000 },
      { id: "W-2", spawn: 3000, merge: 3000, want: 0 },
      { id: "W-3", spawn: 9000, merge: 4000, want: null },
      { id: "W-4", spawn: null, merge: 4000, want: null },
    ];
    for (const c of cases) {
      store.insertCardIfMissing({ ...blank, card_id: CardId.parse(c.id), spawn_time: c.spawn });
      store.recordMerge({
        card_id: CardId.parse(c.id),
        repo: "r",
        merge_time: c.merge,
        card_class: "1-3",
      });
    }
    const got = cases.map((c) => {
      try {
        return store.getCard(CardId.parse(c.id))?.wall_time_ms;
      } catch {
        return "unreadable";
      }
    });
    expect(got).toEqual(cases.map((c) => c.want));
    store.close();
  });
});

describe("migration of negative wall times", () => {
  test("nulls only the negative row and keeps the cards readable", () => {
    const path = join(tempDir(), "old.db");
    const old = new Database(path);
    old.run("PRAGMA foreign_keys = ON");
    const before = MIGRATIONS.filter((m) => m.version < 72);
    for (const m of before) {
      old.run(m.sql);
      m.after?.(old, 1000);
    }
    old.run(`PRAGMA user_version = ${before.length}`);
    const ins = old.query(
      "INSERT INTO cards (card_id, repo, spawn_time, merge_time, wall_time_ms) VALUES (?, 'r', 100, 200, ?)",
    );
    ins.run(CardId.parse("M-1"), -50);
    ins.run(CardId.parse("M-2"), 0);
    ins.run(CardId.parse("M-3"), 70);
    ins.run(CardId.parse("M-4"), null);
    old.close();

    open(path).close();
    const store = open(path);
    let threw = false;
    let rows: ReturnType<Store["listCards"]> = [];
    try {
      rows = store.listCards();
    } catch {
      threw = true;
    }
    expect(threw).toBe(false);
    expect(rows.map((r) => [String(r.card_id), r.wall_time_ms, r.merge_time])).toEqual([
      ["M-1", null, 200],
      ["M-2", 0, 200],
      ["M-3", 70, 200],
      ["M-4", null, 200],
    ]);
    store.close();
  });
});
