/**
 * A separate process that opens the store once, released at the same moment as its
 * peers. argv: <barrier dir> <index> <db path>.
 * Prints one JSON line: {"ok":true,"version":N} or {"ok":false,"error":...}.
 */
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { awaitStart } from "../../helpers/race.ts";

const [barrierDir, index, dbPath] = Bun.argv.slice(2);
if (barrierDir === undefined || index === undefined || dbPath === undefined) {
  console.error("usage: store-open.worker.ts <barrier dir> <index> <db path>");
  process.exit(2);
}
awaitStart(barrierDir, index);
const res = Store.open(dbPath, new FakeClock());
if (res.ok) {
  console.log(JSON.stringify({ ok: true, version: res.value.schemaVersion() }));
  res.value.close();
} else {
  console.log(JSON.stringify({ ok: false, error: res.error }));
  process.exitCode = 1;
}
