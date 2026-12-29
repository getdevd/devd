/**
 * One verify call in the gate race test.
 * argv: <barrier dir> <index> <repo dir> <check file> <lock dir> <shared dir> <env JSON>.
 *
 * Released with its peer, it runs `verifyCard` on its own repo against the shared lock
 * directory. Its waiting notice is appended to `<shared dir>/notice`. It prints one JSON
 * line: {"error":<kind or null>}.
 */
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { CardId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import { verifyCard } from "../../../src/verify/verify.ts";
import { awaitStart, realClock } from "../../helpers/race.ts";
import { withoutLiveOutputLine } from "../../helpers/tmp.ts";

const [barrierDir, index, repoDir, checkPath, lockDir, sharedDir, envJson] = Bun.argv.slice(2);
if (
  barrierDir === undefined ||
  index === undefined ||
  repoDir === undefined ||
  checkPath === undefined ||
  lockDir === undefined ||
  sharedDir === undefined ||
  envJson === undefined
) {
  console.error(
    "usage: gate-contender.worker.ts <barrier> <index> <repo> <check> <locks> <shared> <env>",
  );
  process.exit(2);
}
const env = z.record(z.string(), z.string()).parse(JSON.parse(envJson));
mkdirSync(sharedDir, { recursive: true });
const store = Store.open(join(sharedDir, `store-${index}.db`), realClock);
if (!store.ok) {
  console.error(`store: ${store.error.kind}`);
  process.exit(2);
}
awaitStart(barrierDir, index);
// Worker 1 tries the gate only once worker 0's test command runs, so worker 0 holds it
// and worker 1 must wait for it.
if (index !== "0") {
  const deadline = realClock.now() + 60_000;
  while (!existsSync(join(sharedDir, "started"))) {
    if (realClock.now() > deadline) throw new Error("worker 0 never started its command");
    await realClock.sleep(10);
  }
}
const outcome = await verifyCard(
  { card: CardId.parse(`MOX-${Number(index) + 1}`), checkPath, cwd: repoDir },
  {
    clock: realClock,
    logger: new MemoryLogger(realClock),
    env,
    store: store.value,
    lockDir,
    notice: (line) => {
      const text = withoutLiveOutputLine(line);
      if (text !== "") appendFileSync(join(sharedDir, "notice"), text);
    },
  },
);
store.value.close();
console.log(JSON.stringify({ error: outcome.error?.kind ?? null }));
