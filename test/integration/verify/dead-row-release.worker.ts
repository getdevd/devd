/**
 * One release of a dead verify row in the release race test.
 * argv: <barrier dir> <index> <db path> <card> <admitted event id>.
 * Released with its peers, it calls `releaseVerifyOpen` and prints `true` or `false`.
 */
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { awaitStart, realClock } from "../../helpers/race.ts";

const [barrierDir, index, dbPath, card, admitted] = Bun.argv.slice(2);
if (
  barrierDir === undefined ||
  index === undefined ||
  dbPath === undefined ||
  card === undefined ||
  admitted === undefined
) {
  console.error("usage: dead-row-release.worker.ts <barrier> <index> <db> <card> <admitted>");
  process.exit(2);
}
const store = Store.open(dbPath, realClock);
if (!store.ok) {
  console.error(`store: ${store.error.kind}`);
  process.exit(2);
}
awaitStart(barrierDir, index);
process.stdout.write(String(store.value.releaseVerifyOpen(CardId.parse(card), Number(admitted))));
store.value.close();
