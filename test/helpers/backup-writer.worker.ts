// Writer process of the backup test: appends events to the store until the file STOP exists.
// Prints one JSON line: how many commits succeeded and the first error text.
import { existsSync } from "node:fs";
import { systemClock } from "../../src/core/clock.ts";
import { Store } from "../../src/core/store.ts";

const [db, stop] = [process.argv[2] ?? "", process.argv[3] ?? ""];
const opened = Store.open(db, systemClock);
if (!opened.ok) throw new Error(opened.error.kind);
const store = opened.value;
let ok = 0;
let error = "";
const limit = Number(process.argv[4] ?? "0") || Number.POSITIVE_INFINITY;
const end = systemClock.now() + 20000;
while (ok < limit && !existsSync(stop) && systemClock.now() < end) {
  try {
    store.appendEvent("proof.row", { n: ok, pad: "y".repeat(100) });
    ok++;
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
    break;
  }
}
console.log(JSON.stringify({ commits: ok, error }));
