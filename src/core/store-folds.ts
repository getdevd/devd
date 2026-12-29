import type { Database } from "bun:sqlite";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ParsedEventRow } from "./event-row.parser.ts";
import { decodeFoldState, encodeFoldState, type FoldDef } from "./fold-state.parser.ts";

/** The table of stored folds: one row per fold name. */
export const EVENT_FOLDS_SQL = `CREATE TABLE IF NOT EXISTS event_folds (
  name TEXT PRIMARY KEY,
  version INTEGER,
  last_id INTEGER,
  state TEXT
)`;

const ROW_SQL = "SELECT version, last_id, state FROM event_folds WHERE name = ?";
const MAX_ID_SQL = "SELECT COALESCE(MAX(id), 0) AS id FROM events";

/**
 * Replaces the row only with a higher version, the same version and a higher `last_id`, or,
 * for the rebuild of an invalid row, when the stored row is still the row that was read. So
 * a slower process never writes an older state over a newer one.
 */
const UPSERT_SQL = `INSERT INTO event_folds (name, version, last_id, state)
  VALUES ($name, $version, $last, $state)
  ON CONFLICT (name) DO UPDATE SET
    version = excluded.version, last_id = excluded.last_id, state = excluded.state
  WHERE excluded.version > event_folds.version
    OR (excluded.version = event_folds.version AND excluded.last_id > event_folds.last_id)
    OR ($exact = 1 AND event_folds.version IS $readVersion AND event_folds.last_id IS $readLast
        AND event_folds.state IS $readState)`;

/** What the fold calls of one fold did in this process: the poll logs one `fold` record each. */
export type FoldStats = {
  calls: number;
  /** The event rows `step` applied. */
  rows: number;
  /** True when any call started from `init()`. */
  rebuilt: boolean;
  /** The size in bytes of the state text at the last call that had it. */
  state_bytes: number;
  load_ms: number;
  decode_ms: number;
  step_ms: number;
  encode_ms: number;
};

/** A fold event the poll logs as it is. */
export type FoldNote =
  | { readonly kind: "fold_invalid"; readonly name: string; readonly reason: string }
  | { readonly kind: "fold_write_skipped"; readonly name: string; readonly waited_ms: number };

const STATS = new Map<string, FoldStats>();
const NOTES: FoldNote[] = [];

/** The fold stats of this process by fold name, and its fold notes, oldest first. */
export function foldRecords(): { stats: Map<string, FoldStats>; notes: readonly FoldNote[] } {
  return { stats: STATS, notes: NOTES };
}

/** The time fold writes in this process may wait for the write lock, in all. */
const FOLD_LOCK_WAIT_MS = 1000;
let lockWaitLeftMs = FOLD_LOCK_WAIT_MS;

/** What a fold call needs from its store. */
export type FoldEnv = {
  readonly db: Database;
  /** Parses raw event rows and counts them in `events_read`. */
  readonly parse: (rows: unknown[]) => ParsedEventRow[];
  /** True inside an immediate transaction of this connection. */
  readonly immediate: boolean;
  /** The busy timeout of the store, set again after a fold write. */
  readonly busyMs: number;
};

/** A value SQLite gives back, and takes again as a parameter. */
type Cell = string | number | bigint | Uint8Array | null;
type StoredRow = { readonly version: Cell; readonly last_id: Cell; readonly state: Cell };

/**
 * How a call starts: from the stored state after `last_id` (`current`), from `init()` for a
 * missing or older row (`rebuild`) or an invalid one (`invalid`), or from `init()` with no
 * write for a row of a newer version (`newer`).
 */
type Plan =
  | { readonly kind: "current"; readonly last: number; readonly text: string }
  | { readonly kind: "rebuild" | "newer" }
  | { readonly kind: "invalid"; readonly reason: string };

const isCount = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

function planOf(def: FoldDef<unknown>, row: StoredRow | null, max: number): Plan {
  if (row === null) return { kind: "rebuild" };
  const { version, last_id, state } = row;
  if (!isCount(version) || version === 0) return { kind: "invalid", reason: "bad version" };
  if (version > def.version) return { kind: "newer" };
  if (version < def.version) return { kind: "rebuild" };
  if (!isCount(last_id)) return { kind: "invalid", reason: "bad last_id" };
  if (last_id > max) return { kind: "invalid", reason: "last_id above the newest event" };
  if (typeof state !== "string") return { kind: "invalid", reason: "state is not text" };
  return { kind: "current", last: last_id, text: state };
}

function reading<T>(db: Database, fn: () => T): T {
  return db.inTransaction ? fn() : db.transaction(fn)();
}

function eventRows(env: FoldEnv, kinds: readonly string[], after: number, max: number) {
  const marks = kinds.map(() => "?").join(", ");
  const rows = env.db
    .query(
      `SELECT id, at, kind, data FROM events WHERE kind IN (${marks}) AND id > ? AND id <= ? ORDER BY id`,
    )
    .all(...kinds, after, max);
  return env.parse(rows);
}

const ms = () => performance.now();

/**
 * The state of `def` over every event up to the newest: the stored state with the events of
 * its kinds after its `last_id` applied. The read is one read transaction; the events
 * applied, the state is stored in a short write transaction when it or the cursor changed.
 * A write that cannot get the lock is skipped: the next call applies the same events again.
 * Inside an immediate transaction the call reads and writes in it; inside a deferred one it
 * throws.
 */
export function runFold<S>(env: FoldEnv, def: FoldDef<S>): S {
  const { db } = env;
  if (db.inTransaction && !env.immediate)
    throw new Error(`fold ${def.name}: called inside a deferred transaction`);
  const t: Times = { load: 0, decode: 0, step: 0, encode: 0 };
  const loaded = load(env, def, t);
  const start = ms();
  const state = loaded.state ?? def.init();
  for (const e of loaded.rows) def.step(state, e);
  t.step = ms() - start;
  if (!db.inTransaction) holdAfterRead(def.name);
  const bytes = save(env, def, loaded, state, t);
  count(def.name, loaded.rows.length, loaded.plan.kind !== "current", bytes, t);
  return state;
}

type Times = { load: number; decode: number; step: number; encode: number };

type Loaded<S> = {
  readonly row: StoredRow | null;
  readonly max: number;
  readonly plan: Plan;
  /** The rows to apply, oldest first. */
  readonly rows: ParsedEventRow[];
  /** The decoded stored state, or null to start from `init()`. */
  readonly state: S | null;
};

/**
 * The stored row, the newest event id and the rows to apply, in one read transaction, then
 * the decoded state. A state that does not decode makes the row invalid: the rows up to the
 * same id are read again from the first.
 */
function load<S>(env: FoldEnv, def: FoldDef<S>, t: Times): Loaded<S> {
  const { db } = env;
  let start = ms();
  const read = reading(db, () => {
    const row = db.query<StoredRow, [string]>(ROW_SQL).get(def.name);
    const max = db.query<{ id: number }, []>(MAX_ID_SQL).get()?.id ?? 0;
    const plan = planOf(def, row, max);
    const after = plan.kind === "current" ? plan.last : 0;
    return { row, max, plan, rows: eventRows(env, def.kinds, after, max) };
  });
  t.load = ms() - start;
  const { plan } = read;
  if (plan.kind !== "current") {
    if (plan.kind === "invalid") invalid(def.name, plan.reason);
    return { ...read, state: null };
  }
  start = ms();
  const decoded = decodeStored(def, plan.text);
  t.decode = ms() - start;
  if (decoded.ok) return { ...read, state: decoded.state };
  const reason = `state does not decode: ${decoded.error}`;
  invalid(def.name, reason);
  // The ids up to `max` were all committed at the first read, so this read sees the same rows.
  start = ms();
  const rows = reading(db, () => eventRows(env, def.kinds, 0, read.max));
  t.load += ms() - start;
  return { ...read, plan: { kind: "invalid", reason }, rows, state: null };
}

function invalid(name: string, reason: string): void {
  NOTES.push({ kind: "fold_invalid", name, reason });
}

/**
 * Stores the state when it or the cursor changed, unless the stored row is of a newer
 * version. Returns the size of the state text: the new one, or the stored one.
 */
function save<S>(env: FoldEnv, def: FoldDef<S>, loaded: Loaded<S>, state: S, t: Times): number {
  const { row, max, plan } = loaded;
  if (plan.kind === "newer") return 0;
  if (plan.kind === "current" && max === plan.last) return Buffer.byteLength(plan.text);
  const start = ms();
  const text = encodeFoldState(def.encode(state));
  t.encode = ms() - start;
  write(env, def, {
    name: def.name,
    version: def.version,
    last: max,
    state: text,
    exact: plan.kind === "invalid" ? 1 : 0,
    readVersion: row?.version ?? null,
    readLast: row?.last_id ?? null,
    readState: row?.state ?? null,
  });
  return Buffer.byteLength(text);
}

/** The stored state decoded, or why it does not decode. */
function decodeStored<S>(
  def: FoldDef<S>,
  text: string,
): { ok: true; state: S } | { ok: false; error: string } {
  try {
    return { ok: true, state: def.decode(decodeFoldState(text)) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Adds one call to the stats of the fold. */
function count(name: string, rows: number, rebuilt: boolean, bytes: number, t: Times): void {
  const stats = STATS.get(name) ?? {
    calls: 0,
    rows: 0,
    rebuilt: false,
    state_bytes: 0,
    load_ms: 0,
    decode_ms: 0,
    step_ms: 0,
    encode_ms: 0,
  };
  stats.calls += 1;
  stats.rows += rows;
  stats.rebuilt ||= rebuilt;
  stats.state_bytes = bytes;
  stats.load_ms += t.load;
  stats.decode_ms += t.decode;
  stats.step_ms += t.step;
  stats.encode_ms += t.encode;
  STATS.set(name, stats);
}

type UpsertParams = {
  name: string;
  version: number;
  last: number;
  state: string;
  exact: number;
  readVersion: Cell;
  readLast: Cell;
  readState: Cell;
};

/** Stores the row; outside a transaction, only when the write lock comes within the wait left. */
function write(env: FoldEnv, def: FoldDef<unknown>, params: UpsertParams): void {
  const { db } = env;
  if (db.inTransaction) {
    db.query(UPSERT_SQL).run(params);
    return;
  }
  const started = ms();
  db.run(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(lockWaitLeftMs))}`);
  try {
    db.run("BEGIN IMMEDIATE");
  } catch (e) {
    if (!lockBusy(e)) throw e;
    NOTES.push({
      kind: "fold_write_skipped",
      name: def.name,
      waited_ms: Math.round(ms() - started),
    });
    return;
  } finally {
    lockWaitLeftMs -= ms() - started;
    db.run(`PRAGMA busy_timeout = ${env.busyMs}`);
  }
  try {
    db.query(UPSERT_SQL).run(params);
    db.run("COMMIT");
  } catch (e) {
    if (db.inTransaction) db.run("ROLLBACK");
    throw e;
  }
}

function lockBusy(e: unknown): boolean {
  if (!(e instanceof Error) || !("code" in e) || typeof e.code !== "string") return false;
  return e.code.startsWith("SQLITE_BUSY") || e.code.startsWith("SQLITE_LOCKED");
}

/**
 * Test hook, read only when `DEVD_TEST_FOLD_HOLD` names a directory: after its read, a fold
 * call outside a transaction creates `read` there and waits up to 30 s for `release`.
 */
function holdAfterRead(name: string): void {
  const dir = process.env.DEVD_TEST_FOLD_HOLD;
  if (dir === undefined || dir === "") return;
  writeFileSync(join(dir, "read"), name);
  const stop = Date.now() + 30_000;
  while (!existsSync(join(dir, "release")) && Date.now() < stop) Bun.sleepSync(10);
}
