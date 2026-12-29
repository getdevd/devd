import { Database } from "bun:sqlite";
import { join } from "node:path";
import { FakeClock } from "../../src/core/clock.ts";
import type { FoldDef } from "../../src/core/fold-state.parser.ts";
import { Store } from "../../src/core/store.ts";
import { tempDir } from "./tmp.ts";

/** A row to insert as it is: kind, data, time. A data field that is undefined is left out. */
export type RawEvent = readonly [kind: string, data: Record<string, unknown>, at: number];

/** A seeded random source in [0, 1), so a failing case can be run again. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One item of the list, chosen by `r`. */
export function pick<T>(r: () => number, items: readonly T[]): T {
  const item = items[Math.floor(r() * items.length)];
  if (item === undefined) throw new Error("pick from an empty list");
  return item;
}

/** A store file with the current schema, closed. */
export function newStorePath(name = "devd.db"): string {
  const path = join(tempDir(), name);
  openStore(path).close();
  return path;
}

export function openStore(path: string, now = 1_800_000_000_000): Store {
  const res = Store.open(path, new FakeClock(now));
  if (!res.ok) throw new Error(res.error.kind);
  return res.value;
}

/** Inserts the rows in order, in one transaction, with no check of their data. */
export function insertRows(path: string, rows: readonly RawEvent[]): void {
  const db = new Database(path);
  db.run("PRAGMA busy_timeout = 5000");
  const ins = db.prepare("INSERT INTO events (at, kind, data) VALUES (?, ?, ?)");
  db.transaction(() => {
    for (const [kind, data, at] of rows) ins.run(at, kind, JSON.stringify(data));
  })();
  db.close();
}

/** The stored row of a fold, or null. */
export function foldRow(
  path: string,
  name: string,
): { version: unknown; last_id: unknown; state: unknown } | null {
  const db = new Database(path, { readonly: true });
  const row = db
    .query<{ version: unknown; last_id: unknown; state: unknown }, [string]>(
      "SELECT version, last_id, state FROM event_folds WHERE name = ?",
    )
    .get(name);
  db.close();
  return row;
}

/**
 * Inserts the rows in `chunks` parts cut at random places and folds after each part with a
 * new store, as a new process would.
 */
export function foldInChunks(
  path: string,
  def: FoldDef<unknown>,
  rows: readonly RawEvent[],
  chunks: number,
  r: () => number,
): void {
  const cuts = new Set<number>();
  while (cuts.size < chunks - 1) cuts.add(1 + Math.floor(r() * (rows.length - 1)));
  const edges = [0, ...[...cuts].sort((a, b) => a - b), rows.length];
  for (let i = 0; i + 1 < edges.length; i++) {
    insertRows(path, rows.slice(edges[i], edges[i + 1]));
    const store = openStore(path);
    store.fold(def);
    store.close();
  }
}
