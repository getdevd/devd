import { Database } from "bun:sqlite";
import { z } from "zod";

/** Every row of every table of a store file, so a test compares contents and not only counts. */
export function dumpStore(path: string): Record<string, unknown[]> {
  const db = new Database(path, { readonly: true });
  try {
    const tables = z
      .array(z.object({ name: z.string() }))
      .parse(
        db
          .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
          .all(),
      );
    const out: Record<string, unknown[]> = {};
    for (const { name } of tables.sort((a, b) => a.name.localeCompare(b.name)))
      out[name] = db.query(`SELECT * FROM "${name}" ORDER BY rowid`).all();
    return out;
  } finally {
    db.close();
  }
}
