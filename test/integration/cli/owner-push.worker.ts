/**
 * One `devd poll` in its own process. Usage:
 * bun owner-push.worker.ts <home> <log-file> <go-file|-> <quit-file|-> <route>
 * The process writes `<log-file>.ready-<pid>`, then waits for the go file. The owner transport
 * is the one `owner_push.transport_url` of the config in <home>; every call goes to the
 * path <route> of it, so the server can tell this process from another. After the poll the process
 * writes `<log-file>.done` and, with a quit file, stays alive until that file exists.
 */

import { writeFileSync } from "node:fs";
import { main } from "../../../src/cli/router.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { realClock, waitForFile } from "../../helpers/race.ts";

const [home = "", log = "", go = "-", quit = "-", route = "w"] = Bun.argv.slice(2);
writeFileSync(`${log}.ready-${process.pid}`, "1");
if (go !== "-") await waitForFile(go);
const never = () => {
  throw new Error("never reached");
};
const code = await main(["poll"], {
  clock: realClock,
  env: { HOME: home },
  cwd: "/nonexistent",
  out: () => {},
  err: (t) => process.stderr.write(t),
  which: () => null,
  tracker: never,
  reviewer: never,
  verifyResults: storedVerifyResults,
  runner: never,
  git: gitRunner,
  codeHost: never,
  readStdin: async () => "",
  // Keep machine health independent of the filesystem hosting this concurrency fixture.
  probe: fakeProbe(),
  ownerFetch: Object.assign(
    (input: string | URL | Request, init?: RequestInit) =>
      fetch(String(input).replace(/\/(send|receive)$/, `/${route}/$1`), init),
    { preconnect: () => {} },
  ),
});
writeFileSync(`${log}.done`, String(code));
if (quit !== "-") await waitForFile(quit);
process.exitCode = code;
