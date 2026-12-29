import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { z } from "zod";
import { LATEST_SCHEMA_VERSION, sqliteVersion } from "./store.ts";

export const SOURCE_MIGRATION_ENV = "DEVD_ALLOW_SOURCE_MIGRATION";

const UserVersion = z.strictObject({ user_version: z.number().int().nonnegative() });

/** The store's schema version, read through SQLite only. Null when unreadable. */
function readVersion(path: string): number | null {
  try {
    const db = new Database(path, { readonly: true });
    try {
      return UserVersion.parse(db.query("PRAGMA user_version").get()).user_version;
    } finally {
      db.close();
    }
  } catch {
    // A read-only open can fail on a WAL file with no -wal; a connection that may write
    // reads it then. Never a raw descriptor: its close drops this process's SQLite locks.
  }
  // With a -wal, the read below could be the last close and checkpoint it; skip it then.
  return existsSync(`${path}-wal`) ? null : sqliteVersion(path);
}

/**
 * Refusal text when a source run (a `bun` process) would migrate an older store, else
 * null. The installed release is a compiled binary and always migrates. The store is
 * only read: no migration and no write of its own.
 */
export function liveStoreRefusal(args: {
  readonly execPath: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly dbPath: string;
}): string | null {
  if (!basename(args.execPath).startsWith("bun")) return null;
  if (args.env[SOURCE_MIGRATION_ENV] === "1") return null;
  if (!existsSync(args.dbPath)) return null;
  const found = readVersion(args.dbPath);
  if (found === null || found >= LATEST_SCHEMA_VERSION) return null;
  return `devd: refused: this source run would migrate the store at ${args.dbPath} from schema ${found} to ${LATEST_SCHEMA_VERSION}, and the installed devd could no longer open it; set ${SOURCE_MIGRATION_ENV}=1 to allow it\n`;
}
