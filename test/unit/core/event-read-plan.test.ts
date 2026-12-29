/** The key reads search the index on kind and field, and return the rows a plain filter returns. */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import * as storeModule from "../../../src/core/store.ts";
import { eventCandidateSql, Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const ORDERS: ("oldest" | "newest")[] = ["oldest", "newest"];
const field = (f: string) => `json_extract(data, '$.${f}') = ?`;

function open(): { store: Store; path: string } {
  const path = join(tempDir(), "devd.db");
  const res = Store.open(path, new FakeClock(NOW));
  if (!res.ok) throw new Error(res.error.kind);
  return { store: res.value, path };
}

function plan(path: string, sql: string): string[] {
  const db = new Database(path, { readonly: true });
  try {
    return db
      .query(`EXPLAIN QUERY PLAN ${sql}`)
      .all()
      .map((r) => z.object({ detail: z.string() }).parse(r).detail);
  } finally {
    db.close();
  }
}

describe("query plans", () => {
  test("a read by kind and card, session or project searches the kind and field index", () => {
    const { path } = open();
    const reads: [string, string][] = [
      ["card", "events_kind_card_connection"],
      ["session", "events_kind_session"],
      ["project", "events_kind_project"],
    ];
    for (const [f, index] of reads)
      for (const order of ORDERS) {
        const lines = plan(path, eventCandidateSql(field(f), order, {}, 1));
        const search = lines.find((l) => l.startsWith("SEARCH events"));
        expect(search).toContain(index);
        expect(search).toContain("kind=?");
        expect(search).toContain("<expr>=?");
        expect(lines.join(";")).not.toContain("events_by_card");
        expect(lines.join(";")).not.toContain("SCAN events");
      }
  });

  test("each part of hasCardDone searches a kind and card index or events_card_done", () => {
    const { path } = open();
    // A namespace read, so a base without the export fails by assertion, not by import.
    const sql: unknown = Reflect.get(storeModule, "HAS_CARD_DONE_SQL");
    expect(typeof sql).toBe("string");
    const lines = plan(path, String(sql));
    const joined = lines.join(";");
    expect(joined).not.toContain("events_by_card");
    expect(joined).not.toContain("SCAN events");
    const searches = lines.filter((l) => l.startsWith("SEARCH events"));
    expect(searches.length).toBe(4);
    expect(searches[0]).toContain("events_card_done");
    expect(searches[0]).toContain("<expr>=?");
    for (const s of searches.slice(1)) {
      expect(s).toContain("events_kind_card_connection");
      expect(s).toContain("kind=?");
      expect(s).toContain("<expr>=?");
    }
  });
});

const KINDS = ["card.landed", "card.done", "card.moved", "verify.sent-back", "verify.reopened"];
const CARDS = ["A-1", "B-2", "C-3"];

/** Events of several cards and kinds, in an order that is not grouped by card or kind. */
function fill(store: Store, path: string): void {
  for (let i = 0; i < 60; i++) {
    const card = CARDS[(i * 7) % 3] ?? "";
    const kind = KINDS[(i * 5 + (i % 4)) % KINDS.length] ?? "";
    if (kind === "card.landed") store.appendEvent(kind, { card, commit: `c${i}`, seq: i });
    else if (kind === "card.moved")
      store.appendEvent(kind, { card, from: i % 2 ? "done" : "todo", to: "todo" });
    else store.appendEvent(kind, { card });
  }
  // Times that do not follow the ids, so an order by time would differ from the order by id.
  const db = new Database(path);
  db.run("UPDATE events SET at = (id * 7919) % 1009");
  db.close();
}

/** `hasCardDone` by a plain filter over all events in id order. */
function plainDone(store: Store, card: string): boolean {
  let done = false;
  for (const e of store.eventsOfKind(...KINDS)) {
    if (e.data.card !== card) continue;
    if (e.kind === "card.done") done = true;
    else if (e.kind !== "card.moved" || e.data.from === "done") done = false;
  }
  return done;
}

describe("same rows as a plain filter", () => {
  test("eventWhere, newestLanding, landingFloor and hasCardDone", () => {
    const { store, path } = open();
    fill(store, path);
    for (const card of CARDS) {
      for (const kind of KINDS) {
        const rows = store.eventsOfKind(kind).filter((e) => e.data.card === card);
        expect(store.eventWhere(kind, { card }, "oldest")?.id).toBe(rows[0]?.id);
        expect(store.eventWhere(kind, { card }, "newest")?.id).toBe(rows.at(-1)?.id);
      }
      const landed = store.eventsOfKind("card.landed").filter((e) => e.data.card === card);
      expect(store.landingFloor(card)).toBe(landed.at(-1)?.id ?? 0);
      expect(store.newestLanding(card)?.commit).toBe(`c${landed.at(-1)?.data.seq}`);
      expect(store.hasCardDone(card)).toBe(plainDone(store, card));
    }
  });

  test("a match on a field named like an Object property still reads", () => {
    const { store } = open();
    store.appendEvent("card.done", { card: "A-1", toString: "x" });
    expect(store.eventWhere("card.done", { toString: "x" }, "newest")?.data.card).toBe("A-1");
  });
});
