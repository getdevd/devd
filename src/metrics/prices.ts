/**
 * The dated price table: the shipped seed rows plus the rows in `~/.devd/prices.json`. A row is
 * only ever appended. A turn is priced by the row of its provider and model whose
 * `effective_from` is the latest on or before the turn's UTC date.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Clock } from "../core/clock.ts";
import {
  type Config,
  devdHome,
  type PriceRow,
  SEED_EFFECTIVE_FROM,
  SEED_PRICES,
} from "../core/config.ts";
import { acquireLock, describeLockError } from "../core/locks.ts";
import type { Pricer } from "./cost.ts";
import { providerOf } from "./provider.ts";

const Rate = z.number().nonnegative();
const Row = z.strictObject({
  provider: z.string().min(1),
  model: z.string().min(1),
  effective_from: z.iso.date(),
  input: Rate,
  cache_write: Rate,
  cache_read: Rate,
  output: Rate,
  source: z.string().min(1),
});
const File = z.strictObject({ rows: z.array(Row) });

/** How long a writer waits for the prices file lock. */
const LOCK_WAIT_MS = 5000;

/** The source text of a row made from a `usage.prices` override. */
const MIGRATED_SOURCE = "usage.prices config override";

export function pricesPath(env: Readonly<Record<string, string | undefined>>): string {
  return join(devdHome(env), "prices.json");
}

/** The UTC date (YYYY-MM-DD) of an epoch ms. */
export function utcDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** The text of a file of rows: one row per line, so an append leaves the old bytes as they are. */
function render(rows: readonly PriceRow[]): string {
  return `{"rows":[\n${rows.map((r) => JSON.stringify(r)).join(",\n")}\n]}\n`;
}

/** The rows in the file; none when it is absent. Throws a readable error on a bad file. */
function readStoredRows(path: string): PriceRow[] {
  if (!existsSync(path)) return [];
  try {
    return File.parse(JSON.parse(readFileSync(path, "utf8"))).rows;
  } catch (e) {
    throw new Error(`${path} is not a price file: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Appends the rows that `produce` makes from the rows now stored. The file is locked from the
 * read to the rename, so two processes never drop each other's rows. The text of the rows already
 * there is kept byte for byte, and the file is replaced by a rename, so a reader never sees half
 * a file. Returns the rows it appended.
 */
export async function appendRows(
  path: string,
  clock: Clock,
  produce: (stored: readonly PriceRow[]) => readonly PriceRow[],
): Promise<readonly PriceRow[]> {
  mkdirSync(dirname(path), { recursive: true });
  const lock = await acquireLock(`${path}.lock`, { timeoutMs: LOCK_WAIT_MS }, { clock });
  if (!lock.ok) throw new Error(`prices file is locked: ${describeLockError(lock.error)}`);
  try {
    const old = readStoredRows(path);
    const rows = produce(old);
    if (rows.length === 0) return rows;
    const text = existsSync(path) ? readFileSync(path, "utf8") : "";
    const tail = "\n]}\n";
    const next =
      old.length > 0 && text.endsWith(tail)
        ? `${text.slice(0, -tail.length)},\n${rows.map((r) => JSON.stringify(r)).join(",\n")}${tail}`
        : render([...old, ...rows]);
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, next);
    renameSync(tmp, path);
    return rows;
  } finally {
    lock.value.release();
  }
}

/**
 * The rows `usage.prices` overrides give that the file does not hold yet, dated `today`. An
 * override is migrated once per provider and model: its date is fixed by the first load, and a
 * later edit of the config never moves it.
 */
function migrated(config: Config, stored: readonly PriceRow[], today: string): PriceRow[] {
  const out: PriceRow[] = [];
  for (const [tool, models] of Object.entries(config.usage?.prices ?? {})) {
    const provider = providerOf(tool, config);
    for (const [model, p] of Object.entries(models)) {
      if (
        stored.some(
          (r) => r.provider === provider && r.model === model && r.source === MIGRATED_SOURCE,
        )
      )
        continue;
      out.push({
        provider,
        model,
        effective_from: today,
        input: p.input,
        cache_write: p.cache_write,
        cache_read: p.cache_read,
        output: p.output,
        source: MIGRATED_SOURCE,
      });
    }
  }
  return out;
}

/**
 * Every price row, with no write: the seed, the stored rows, then the overrides of `usage.prices`
 * that the file does not hold yet, dated today. For a read-only report.
 */
export function readPriceRows(
  env: Readonly<Record<string, string | undefined>>,
  config: Config,
  clock: Pick<Clock, "now">,
): PriceRow[] {
  const stored = readStoredRows(pricesPath(env));
  return [...SEED_PRICES, ...stored, ...migrated(config, stored, utcDate(clock.now()))];
}

/**
 * Every price row, after a write: first migrates any new `usage.prices` override into the file,
 * dated at this first load. For the tick and `devd prices update`, which may write.
 */
export async function loadPriceRows(
  env: Readonly<Record<string, string | undefined>>,
  config: Config,
  clock: Clock,
): Promise<PriceRow[]> {
  const path = pricesPath(env);
  const today = utcDate(clock.now());
  // Read without the lock first: most loads migrate nothing and write nothing.
  if (migrated(config, readStoredRows(path), today).length > 0)
    await appendRows(path, clock, (stored) => migrated(config, stored, today));
  return [...SEED_PRICES, ...readStoredRows(path)];
}

/**
 * The row in force for a provider and model on a UTC date: the latest `effective_from` on or
 * before it, and of equal dates the row listed last. With no date, the newest row. Null: none.
 */
export function rowFor(
  rows: readonly PriceRow[],
  provider: string,
  model: string,
  date: string | null,
): PriceRow | null {
  let best: PriceRow | null = null;
  for (const r of rows) {
    if (r.provider !== provider || r.model !== model) continue;
    if (date !== null && r.effective_from > date) continue;
    if (best === null || r.effective_from >= best.effective_from) best = r;
  }
  return best;
}

/** The newest `effective_from` over every row of `model`; null when it has none. */
export function newestRowDate(rows: readonly PriceRow[], model: string): string | null {
  let best: string | null = null;
  for (const r of rows)
    if (r.model === model && (best === null || r.effective_from > best)) best = r.effective_from;
  return best;
}

/**
 * The price of a turn's model by the `model_registry`: the entry's row, which beats every row of
 * the table; undefined when no entry names the model or the entry has no price, so the table
 * applies.
 */
export function registryRow(
  config: Config,
  tool: string,
  provider: string,
  model: string,
): PriceRow | undefined {
  const entry = config.model_registry?.find(
    (m) => m.model === model && (m.provider === provider || m.provider === tool),
  );
  if (entry?.price === undefined) return undefined;
  return {
    ...entry.price,
    provider,
    model,
    effective_from: SEED_EFFECTIVE_FROM,
    source: "model_registry",
  };
}

/**
 * The table row that prices a model of a provider on a date, or null. A `vertex` model with no row
 * of its own takes the `anthropic` row of the same model id on the same date: the seed rows are the
 * vendor's list price. A turn dated before the first row of its model takes that first row, so it
 * is not counted as 0 USD. Any other provider with no row at all stays unpriced.
 */
export function tableRowFor(
  rows: readonly PriceRow[],
  provider: string,
  model: string,
  date: string | null,
): PriceRow | null {
  const own =
    rowFor(rows, provider, model, date) ?? (date === null ? null : firstRow(rows, provider, model));
  if (own !== null || provider !== "vertex") return own;
  return (
    rowFor(rows, "anthropic", model, date) ??
    (date === null ? null : firstRow(rows, "anthropic", model))
  );
}

/** The row with the earliest `effective_from` of a provider and model, the first of equal dates. */
function firstRow(rows: readonly PriceRow[], provider: string, model: string): PriceRow | null {
  let best: PriceRow | null = null;
  for (const r of rows)
    if (
      r.provider === provider &&
      r.model === model &&
      (best === null || r.effective_from < best.effective_from)
    )
      best = r;
  return best;
}

/** A pricer over dated rows: each turn by the row in force on its UTC date, by its derived provider. */
export function datedPricer(rows: readonly PriceRow[], config: Config): Pricer {
  return {
    price: (t) => {
      const provider = providerOf(t.runtime, config);
      if (t.model === null) return null;
      const registered = registryRow(config, t.runtime, provider, t.model);
      if (registered !== undefined) return registered;
      return tableRowFor(rows, provider, t.model, t.at === null ? null : utcDate(t.at));
    },
    provider: (t) => providerOf(t.runtime, config),
  };
}

/** The newest `effective_from` of all rows: the date of the table. */
export function tableDate(rows: readonly PriceRow[]): string {
  return rows.reduce((best, r) => (r.effective_from > best ? r.effective_from : best), "");
}
