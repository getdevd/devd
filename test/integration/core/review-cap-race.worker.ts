/**
 * A separate process that raises one card's fix-round cap, released at the same moment as
 * its peers. argv: <barrier dir> <index> <db path> <card>.
 * Prints the raise result as one JSON line.
 */
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { awaitStart } from "../../helpers/race.ts";

const [barrierDir, index, dbPath, card] = Bun.argv.slice(2);
if (barrierDir === undefined || index === undefined || dbPath === undefined || card === undefined) {
  console.error("usage: review-cap-race.worker.ts <barrier dir> <index> <db path> <card>");
  process.exit(2);
}
const store = Store.open(dbPath, new FakeClock(1));
if (!store.ok) {
  console.error(store.error.kind);
  process.exit(2);
}
awaitStart(barrierDir, index);
console.log(JSON.stringify(store.value.addReviewCap(card, "fix")));
store.value.close();
