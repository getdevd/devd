/**
 * A separate process that runs `devd sessions --all --json` on a store the test built.
 * argv: <home> <file with the ids of the running sessions, as JSON> [burn].
 * The command runs in this process and spawns no child, so `process.cpuUsage()` holds all of its CPU.
 * Prints the name, machine and state of each row, and `cpuS`: the user plus system CPU seconds
 * of the measured span. With `burn`, the span first busy-loops for 12 s CPU, so a test can prove
 * a regressed command is seen.
 */
import { readFileSync } from "node:fs";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";

import { FakeClock } from "../../../src/core/clock.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { NO_GIT, StubRunner } from "../../helpers/stub-runner.ts";

const [home, runningFile, burn] = Bun.argv.slice(2);
if (home === undefined || runningFile === undefined) {
  console.error("usage: sessions-hq-shape.worker.ts <home> <running ids file>");
  process.exit(2);
}
const runner = new StubRunner();
for (const id of z.array(z.string()).parse(JSON.parse(readFileSync(runningFile, "utf8"))))
  runner.status_.set(id, "running");
const { factory } = fakeFactory({});
let out = "";
const deps: CliDeps = {
  clock: new FakeClock(1_700_000_100_000),
  env: { HOME: home },
  cwd: home,
  out: (t) => {
    out += t;
  },
  err: () => {},
  which: () => null,
  tracker: factory,
  reviewer: () => {
    throw new Error("not used");
  },
  verifyResults: storedVerifyResults,
  runner: () => runner,
  git: () => NO_GIT,
  codeHost: () => {
    throw new Error("not used");
  },
  readStdin: async () => "",
};

const BURN_CPU_US = 12_000_000;
const before = process.cpuUsage();
if (burn === "burn") {
  // `process.cpuUsage()` counts every thread, so four spinning threads reach the 12 s CPU in
  // about a quarter of the wall time that one thread needs.
  const THREADS = 4;
  const spin = `self.onmessage = (e) => {
    for (;;) {
      const u = process.cpuUsage(e.data.before);
      if (u.user + u.system >= e.data.target) break;
    }
    postMessage("done");
  };`;
  const url = URL.createObjectURL(new Blob([spin], { type: "text/javascript" }));
  await Promise.all(
    Array.from({ length: THREADS }, () => {
      const w = new Worker(url);
      return new Promise<void>((resolve) => {
        w.onmessage = () => {
          w.terminate();
          resolve();
        };
        w.postMessage({ before, target: BURN_CPU_US });
      });
    }),
  );
}
const code = await main(["sessions", "--all", "--json"], deps);
const used = process.cpuUsage(before);
const cpuS = (used.user + used.system) / 1e6;
const Row = z.object({ name: z.string(), machine: z.string(), state: z.string() });
const { sessions } = z.object({ sessions: z.array(Row) }).parse(JSON.parse(out));
console.log(
  JSON.stringify({
    sessions: sessions.map(({ name, machine, state }) => ({ name, machine, state })),
    cpuS,
  }),
);
process.exitCode = code;
