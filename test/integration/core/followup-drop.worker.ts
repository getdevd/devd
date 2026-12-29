/**
 * A separate process that drops one follow-up, released at the same moment as its
 * peers. argv: <barrier dir> <index> <db path> <follow-up id>.
 * Prints the drop result as one JSON line.
 */
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { awaitStart } from "../../helpers/race.ts";

const [barrierDir, index, dbPath, id] = Bun.argv.slice(2);
if (barrierDir === undefined || index === undefined || dbPath === undefined || id === undefined) {
  console.error("usage: followup-drop.worker.ts <barrier dir> <index> <db path> <id>");
  process.exit(2);
}
const store = Store.open(dbPath, new FakeClock(1));
if (!store.ok) {
  console.error(store.error.kind);
  process.exit(2);
}
awaitStart(barrierDir, index);
console.log(JSON.stringify(store.value.dropFollowup("one", Number(id), `worker ${index}`)));
store.value.close();
