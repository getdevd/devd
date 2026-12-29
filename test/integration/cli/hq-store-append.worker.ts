/**
 * Appends events through `devd hq-store appendEvent` against the home at argv[2], in a loop,
 * until the file argv[4] exists. Writes argv[3] after the first append. Prints the count and
 * the slowest append in ms as one JSON line.
 */
import { existsSync, writeFileSync } from "node:fs";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { nap, realClock } from "../../helpers/race.ts";

const [home, ready, stop] = Bun.argv.slice(2);
if (!home || !ready || !stop) throw new Error("usage: <home> <ready> <stop>");
let count = 0;
let maxMs = 0;
let failed = 0;
// The loop ends at the stop file, or after 40 s if the test never writes it.
const until = realClock.now() + 40_000;
while (!existsSync(stop) && realClock.now() < until) {
  let out = "";
  const deps = depsFor(
    { home, clock: new FakeClock(1_800_000_000_000) },
    (t) => {
      out += t;
    },
    () => {},
  );
  const start = realClock.now();
  const code = await main(
    ["hq-store", "appendEvent", JSON.stringify({ kind: "test.append", data: { n: count } })],
    deps,
  );
  maxMs = Math.max(maxMs, realClock.now() - start);
  if (code !== 0 || !out.includes('"ok":true')) failed++;
  count++;
  if (count === 1) writeFileSync(ready, "ready");
  await nap();
}
process.stdout.write(`${JSON.stringify({ count, maxMs, failed })}\n`);
