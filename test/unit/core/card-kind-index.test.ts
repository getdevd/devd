/**
 * The events of one card and some kinds are read through `events_kind_card_connection`, inside a
 * pass and outside one.
 * Command: bun test test/unit/core/card-kind-index.test.ts
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store, storeQueryCounts } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NEED_KINDS = ["owner_need.added", "owner_need.met", "owner_need.closed"];
const OTHER_KINDS = ["pmv.waived", "pmv.unwaived", "card.cause-run"];

function seeded() {
  const path = join(tempDir(), "devd.db");
  const opened = Store.open(path, new FakeClock(1_000_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  for (let i = 0; i < 30; i++) {
    for (const card of ["A-1", "A-2", "A-3"]) {
      const kind = [...NEED_KINDS, ...OTHER_KINDS, "tick.act"][(i + card.length + i * 7) % 7] ?? "";
      store.appendEvent(kind, { card, n: i });
    }
  }
  store.appendEvent("tick.act", { n: 99 });
  return { store, path };
}

const sameAs = (store: Store, card: string, kinds: string[]) =>
  store.cardEvents(card).filter((e) => kinds.includes(e.kind));

describe("the events of one card and some kinds", () => {
  for (const inPass of [false, true]) {
    const where = inPass ? "inside a pass" : "outside a pass";

    test(`both methods return the rows of a filter over all events ${where}`, () => {
      const { store } = seeded();
      if (inPass) store.beginPassReads();
      for (const card of ["A-1", "A-2", "A-3", "A-9"]) {
        const kinds = [OTHER_KINDS[0] ?? "", OTHER_KINDS[2] ?? ""];
        const got = store.cardEventsOfKind(card, ...kinds);
        expect(got).toEqual(sameAs(store, card, kinds));
        if (card !== "A-9") expect(got.length).toBeGreaterThan(0);
        expect(store.ownerNeedEventsOfCard(card)).toEqual(sameAs(store, card, NEED_KINDS));
      }
      if (inPass) store.endPassReads();
      store.close();
    });

    test(`an event of the pass is in the next answer ${where}`, () => {
      const { store } = seeded();
      if (inPass) store.beginPassReads();
      const before = store.cardEventsOfKind("A-1", "pmv.waived").length;
      const needs = store.ownerNeedEventsOfCard("A-1").length;
      const id = store.appendEvent("pmv.waived", { card: "A-1", n: 1000 });
      store.appendEvent("pmv.waived", { card: "A-2", n: 1001 });
      store.appendEvent("owner_need.added", { card: "A-1", n: 1002 });
      const after = store.cardEventsOfKind("A-1", "pmv.waived");
      expect(after.length).toBe(before + 1);
      expect(after.at(-1)?.id).toBe(id);
      expect(store.cardEventsOfKind("A-1", "pmv.unwaived").every((e) => e.id !== id)).toBe(true);
      expect(store.ownerNeedEventsOfCard("A-1").length).toBe(needs + 1);
      if (inPass) store.endPassReads();
      store.close();
    });
  }

  test("a pass makes no whole read of the card events", () => {
    const { store } = seeded();
    const whole = () => storeQueryCounts().get("cardEventsOfKind:whole") ?? 0;
    const before = whole();
    store.beginPassReads();
    store.cardEventsOfKind("A-1", "pmv.waived");
    store.cardEventsOfKind("A-2", "pmv.waived");
    store.endPassReads();
    expect(whole()).toBe(before);
    store.close();
  });

  for (const inPass of [false, true]) {
    test(`the SQL that each method runs ${inPass ? "inside" : "outside"} a pass is a search of the kind and card index`, () => {
      const { store, path } = seeded();
      if (inPass) store.beginPassReads();
      const run: [string, () => unknown][] = [
        ["cardEventsOfKind", () => store.cardEventsOfKind("A-1", "pmv.waived", "card.cause-run")],
        ["ownerNeedEventsOfCard", () => store.ownerNeedEventsOfCard("A-1")],
      ];
      const explain = new Database(path, { readonly: true });
      const proto = Database.prototype;
      const query = proto.query;
      const executed: { sql: string; params: Record<string, string> }[] = [];
      // Every statement that the call prepares and runs is kept with its bindings.
      const patch = (value: unknown) =>
        Object.defineProperty(proto, "query", { value, configurable: true, writable: true });
      patch(function (this: Database, sql: string) {
        const stmt: unknown = Reflect.apply(query, this, [sql]);
        const all: unknown = Reflect.get(Object(stmt), "all");
        Object.defineProperty(stmt, "all", {
          value: (...args: unknown[]) => {
            executed.push({ sql, params: Object.assign({}, ...args) });
            return Reflect.apply(Object(all), stmt, args);
          },
        });
        return stmt;
      });
      try {
        for (const [name, call] of run) {
          executed.length = 0;
          call();
          const selects = executed.filter((e) => /FROM events/.test(e.sql));
          expect(selects.length).toBeGreaterThan(0);
          for (const { sql, params } of selects) {
            const detail = z
              .array(z.object({ detail: z.string() }))
              .parse(explain.query(`EXPLAIN QUERY PLAN ${sql}`).all(params))
              .map((p) => p.detail)
              .join(" | ");
            expect(`${name}: ${detail}`).toMatch(
              /SEARCH events USING INDEX events_kind_card_connection \(kind=\? AND <expr>=\?\)/,
            );
            expect(detail).not.toContain("SCAN events");
            expect(detail).not.toContain("events_by_card");
          }
        }
      } finally {
        patch(query);
        explain.close();
        if (inPass) store.endPassReads();
        store.close();
      }
    });
  }
});
