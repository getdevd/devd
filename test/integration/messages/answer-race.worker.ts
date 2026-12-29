/**
 * `devd answer` as its own process, released at the same moment as its peers.
 * argv: <barrier dir> <index> <home dir> <message id>. The exit code is devd's own.
 */
import { main } from "../../../src/cli/router.ts";
import { systemClock } from "../../../src/core/clock.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { awaitStart } from "../../helpers/race.ts";

const [barrierDir, index, home, id] = Bun.argv.slice(2);
if (barrierDir === undefined || index === undefined || home === undefined || id === undefined) {
  console.error("usage: answer-race.worker.ts <barrier dir> <index> <home dir> <message id>");
  process.exit(2);
}
awaitStart(barrierDir, index);

const never = (what: string) => () => {
  throw new Error(`devd answer never uses ${what}`);
};
const code = await main(["answer", id, `answer ${index}`], {
  clock: systemClock,
  env: { HOME: home },
  cwd: home,
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  which: never("which"),
  tracker: never("a tracker"),
  reviewer: never("a reviewer"),
  verifyResults: storedVerifyResults,
  runner: never("a runner"),
  codeHost: never("a code host"),
  git: never("git"),
  readStdin: async () => "",
});
process.exit(code);
