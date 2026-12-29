/**
 * A separate process that runs the spawn preflight from the directory it was started in.
 * argv: <repo dir> <env as JSON>. Prints the failures as one JSON line.
 */
import { realProbe } from "../../../src/cli/probe.ts";
import { systemClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { preflight } from "../../../src/sessions/preflight.ts";
import { fakeProbe, whichAll } from "../../helpers/preflight.ts";

const [repo, envJson] = Bun.argv.slice(2);
if (repo === undefined || envJson === undefined) {
  console.error("usage: versions.worker.ts <repo dir> <env json>");
  process.exit(2);
}
const clock = systemClock;
const failures = await preflight(repo, process.cwd(), {
  clock: clock,
  logger: new MemoryLogger(clock),
  env: JSON.parse(envJson),
  version: "9.9.9",
  which: whichAll,
  probe: { ...fakeProbe(), bunVersion: realProbe.bunVersion, devdVersion: realProbe.devdVersion },
});
console.log(JSON.stringify(failures));
