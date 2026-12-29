/**
 * A separate process with its own store connection that stores an auto reply for each ask
 * in turn, released at the same moment as its peer. Before each ask it meets the peer at a
 * per-round barrier, so both calls start together. argv: <barrier dir> <index> <db path>
 * <peer index> <first ask id> <asks>. Prints the array of results as one JSON line.
 */
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Store } from "../../../src/core/store.ts";
import { awaitStart, realClock } from "../../helpers/race.ts";

const [barrierDir, index, dbPath, peer, first, count] = Bun.argv.slice(2);
if (
  barrierDir === undefined ||
  index === undefined ||
  dbPath === undefined ||
  peer === undefined ||
  first === undefined ||
  count === undefined
) {
  console.error("usage: store-auto-reply-race.worker.ts <dir> <index> <db> <peer> <first> <asks>");
  process.exit(2);
}
const store = Store.open(dbPath, realClock);
if (!store.ok) {
  console.error(store.error.kind);
  process.exit(2);
}
awaitStart(barrierDir, index);
const pause = new Int32Array(new SharedArrayBuffer(4));
const results: (number | null)[] = [];
for (let k = 0; k < Number(count); k++) {
  writeFileSync(join(barrierDir, `round-${k}-${index}`), "");
  const peerFile = join(barrierDir, `round-${k}-${peer}`);
  const deadline = realClock.now() + 20_000;
  while (!existsSync(peerFile)) {
    if (realClock.now() > deadline) throw new Error("the peer never came");
    Atomics.wait(pause, 0, 0, 1);
  }
  results.push(store.value.storeAutoReply(Number(first) + k, "em", `a${index}`, `q${index}`));
}
console.log(JSON.stringify(results));
store.value.close();
