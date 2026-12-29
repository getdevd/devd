import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const OLD = 300;
/** Events of a large history, many of them acts. */
const HISTORY = 50_000;

function seeded() {
  const path = join(tempDir(), "devd.db");
  const opened = Store.open(path, new FakeClock(1_000_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  for (let i = 0; i < OLD; i++)
    store.appendEvent("tick.act", { key: `old:${i}`, action: "resume", card: "A-1", session: "s" });
  const exit = store.appendEvent("session.exit", { session: "s", name: "eng:A-1", reason: null });
  store.appendEvent("tick.act", {
    key: `exit:${exit}`,
    action: "resume",
    card: "A-1",
    session: "s",
  });
  return { store, path, exit };
}

type Lookup = { hasTickActAfter?: (after: number, key: string, action: string) => boolean | null };

describe("the tick.act lookup of a row", () => {
  test("it finds the act of a key and action stored after the event the key names", () => {
    const { store, exit } = seeded();
    const s: Lookup = store;
    expect(s.hasTickActAfter).toBeDefined();
    expect(s.hasTickActAfter?.(exit, `exit:${exit}`, "resume")).toBe(true);
    expect(s.hasTickActAfter?.(exit, `exit:${exit}`, "raise-cap")).toBe(false);
    expect(s.hasTickActAfter?.(exit, "exit:other", "resume")).toBe(false);
  });

  test("its work does not grow with the history: its plan seeks the key and the action in the index", async () => {
    const mod = await import("../../../src/core/store.ts");
    const sql = "TICK_ACT_AFTER_SQL" in mod ? mod.TICK_ACT_AFTER_SQL : undefined;
    expect(sql).toBeDefined();
    const { store, path } = seeded();
    store.close();
    const db = new Database(path, { readonly: true });
    const plan = z
      .array(z.object({ detail: z.string() }))
      .parse(
        db
          .query(`EXPLAIN QUERY PLAN ${sql ?? ""}`)
          .all({ $after: 1, $key: "k", $action: "resume" }),
      );
    db.close();
    expect(plan.map((p) => p.detail).join(" | ")).toContain(
      "USING INDEX events_tick_act_key (<expr>=? AND <expr>=? AND rowid>?)",
    );
  });

  test("many events that share a key with other actions do not change the answer", () => {
    const { store, path } = seeded();
    store.close();
    const db = new Database(path);
    db.run("BEGIN");
    const add = db.query("INSERT INTO events(at, kind, data) VALUES (1, 'tick.act', $data)");
    for (let i = 0; i < 5_000; i++)
      add.run({ $data: JSON.stringify({ key: "shared", action: `other-${i}`, card: "A-1" }) });
    add.run({ $data: JSON.stringify({ key: "shared", action: "resume", card: "A-1" }) });
    db.run("COMMIT");
    db.close();
    const reopened = Store.open(path, new FakeClock(1_000_000));
    if (!reopened.ok) throw new Error(reopened.error.kind);
    const s: Lookup = reopened.value;
    expect(s.hasTickActAfter?.(0, "shared", "resume")).toBe(true);
    expect(s.hasTickActAfter?.(0, "shared", "raise-cap")).toBe(false);
  });

  test("with many old events a lookup for an old or an id-less key still completes", () => {
    const { store, path } = seeded();
    store.close();
    const db = new Database(path);
    db.run("BEGIN");
    const add = db.query("INSERT INTO events(at, kind, data) VALUES (1, 'tick.act', $data)");
    for (let i = 0; i < 30_000; i++)
      add.run({ $data: JSON.stringify({ key: `fill:${i}`, action: "resume", card: "A-1" }) });
    db.run("COMMIT");
    db.close();
    const reopened = Store.open(path, new FakeClock(1_000_000));
    if (!reopened.ok) throw new Error(reopened.error.kind);
    const s: Lookup = reopened.value;
    // The act of an old key, from the start (the key has no event id), is found.
    expect(s.hasTickActAfter?.(0, "old:3", "resume")).toBe(true);
    expect(s.hasTickActAfter?.(0, "fill:29999", "resume")).toBe(true);
    expect(s.hasTickActAfter?.(0, "no-such-key", "resume")).toBe(false);
  });

  test("on a store that went through the migrations, each query searches an index and never scans the events", async () => {
    const mod = await import("../../../src/core/store.ts");
    const queries: [string, Record<string, string | number>][] = [
      ["TICK_ACT_AFTER_SQL", { $after: 0, $key: "exit:7", $action: "resume" }],
      ["LATEST_EXIT_OF_SQL", { $session: "s" }],
      ["LATEST_EXIT_TIMES_SQL", { $ids: "[]", $limit: 100 }],
    ];
    const { store, path } = seeded();
    store.close();
    const db = new Database(path);
    const insert = db.query("INSERT INTO events (at, kind, data) VALUES (1, $kind, $data)");
    db.transaction(() => {
      for (let i = 0; i < HISTORY; i++) {
        const kind = i % 4 === 0 ? "tick.act" : "session.exit";
        insert.run({
          $kind: kind,
          $data: JSON.stringify({
            key: `exit:${i % 500}`,
            action: "resume",
            session: `s${i % 500}`,
          }),
        });
      }
    })();
    db.close();
    // Reopening runs the store's migrations, as the install step does.
    const opened = Store.open(path, new FakeClock(1_000_000));
    if (!opened.ok) throw new Error(opened.error.kind);
    opened.value.close();
    const check = new Database(path, { readonly: true });
    for (const [name, params] of queries) {
      const sql = name in mod ? Reflect.get(mod, name) : undefined;
      expect(typeof sql).toBe("string");
      // Each query has a hard row limit.
      expect({ name, limit: /LIMIT (\d+|\$limit)/.test(String(sql)) }).toEqual({
        name,
        limit: true,
      });
      const plan = z
        .array(z.object({ detail: z.string() }))
        .parse(check.query(`EXPLAIN QUERY PLAN ${String(sql)}`).all(params))
        .map((p) => p.detail);
      expect({
        name,
        search: plan.some((d) => d.startsWith("SEARCH") && d.includes("USING INDEX")),
      }).toEqual({ name, search: true });
      expect({ name, scan: plan.filter((d) => d.startsWith("SCAN events")) }).toEqual({
        name,
        scan: [],
      });
    }
    check.close();
  });

  test("the newest exit of a session: a hit, a miss and a session with several exits", () => {
    const { store } = seeded();
    expect(typeof Reflect.get(Store.prototype, "latestExitOf")).toBe("function");
    const first = store.appendEvent("session.exit", { session: "m", name: "x", reason: null });
    const last = store.appendEvent("session.exit", { session: "m", name: "x", reason: null });
    expect(store.latestExitOf("m")?.id).toBe(last);
    expect(last).toBeGreaterThan(first);
    expect(store.latestExitOf("none")).toBeNull();
    // The batch query: one row per session of the list, the newest time, none for a miss.
    expect(typeof Reflect.get(Store.prototype, "latestExitTimes")).toBe("function");
    const times = store.latestExitTimes(["m", "none", "s"]);
    expect([...times.keys()].sort()).toEqual(["m", "s"]);
    expect(store.latestExitTimes([]).size).toBe(0);
    // A session with a long exit history is read through its newest exits only.
    for (let i = 0; i < 100; i++)
      store.appendEvent("session.exit", { session: "long", name: "x", reason: null });
    const newest = store.appendEvent("session.exit", { session: "long", name: "x", reason: null });
    expect(store.latestExitOf("long")?.id).toBe(newest);
  });

  test("the latest exit time of a session counts exits of any age in the event order", () => {
    const { store, path } = seeded();
    store.close();
    const db = new Database(path);
    const add = db.query("INSERT INTO events(at, kind, data) VALUES ($at, 'session.exit', $data)");
    // The first exit has the latest time; 100 more with earlier times follow it in the event order.
    add.run({ $at: 9_000_000, $data: JSON.stringify({ session: "w", reason: null }) });
    db.transaction(() => {
      for (let i = 0; i < 100; i++)
        add.run({ $at: 1_000 + i, $data: JSON.stringify({ session: "w", reason: null }) });
    })();
    db.close();
    const reopened = Store.open(path, new FakeClock(1_000_000));
    if (!reopened.ok) throw new Error(reopened.error.kind);
    expect(typeof Reflect.get(Store.prototype, "latestExitTimes")).toBe("function");
    expect(reopened.value.latestExitTimes(["w"]).get("w")).toBe(9_000_000);
    reopened.value.close();
  });
});
