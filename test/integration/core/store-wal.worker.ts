/**
 * Leaves a database whose newest schema version lives only in the WAL file:
 * argv: <db path> <version>. It writes in WAL mode with automatic checkpoints off,
 * then kills itself, so no close ever checkpoints the WAL into the main file.
 */
import { Database } from "bun:sqlite";

const [dbPath, version] = Bun.argv.slice(2);
if (dbPath === undefined || version === undefined) {
  console.error("usage: store-wal.worker.ts <db path> <version>");
  process.exit(2);
}
const db = new Database(dbPath, { create: true });
db.run("PRAGMA journal_mode = WAL");
db.run("PRAGMA wal_autocheckpoint = 0");
db.run("CREATE TABLE future (x TEXT)");
db.run("INSERT INTO future VALUES ('only in the wal')");
db.run(`PRAGMA user_version = ${Number(version)}`);
process.kill(process.pid, "SIGKILL");
