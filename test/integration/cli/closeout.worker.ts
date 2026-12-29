/**
 * One `devd card comment --closeout` command in its own process, with a fake tracker. Usage:
 * bun closeout.worker.ts <home> <gate-file|-> <log-file> <card> <project> [wait-file]
 * With a wait file, the process starts its command only after that file exists.
 * The tracker writes `<log-file>.started` when its comment call begins, waits until the gate
 * file exists, then appends one line to the log file.
 */

import { appendFileSync, writeFileSync } from "node:fs";
import { main } from "../../../src/cli/router.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker } from "../../helpers/fake-tracker.ts";
import { realClock, waitForFile } from "../../helpers/race.ts";

const [home = "", gate = "-", log = "", card = "", project = "", waitFor = ""] = Bun.argv.slice(2);
if (waitFor !== "") await waitForFile(waitFor);
const fake = new FakeTracker([{ id: "s", name: "Todo" }]);
fake.put(card, "Todo", "t");
const comment = fake.comment.bind(fake);
fake.comment = async (id, body) => {
  writeFileSync(`${log}.started`, "1");
  if (gate !== "-") await waitForFile(gate);
  const res = await comment(id, body);
  if (res.ok) appendFileSync(log, `${id} ${body}\n`);
  return res;
};
const never = () => {
  throw new Error("never reached");
};
const code = await main(["card", "comment", card, "x", "--closeout", "--project", project], {
  clock: realClock,
  env: { HOME: home, DEVD_TEST_KEY_ONE: "k" },
  cwd: "/nonexistent",
  out: (t) => process.stdout.write(t),
  err: (t) => process.stderr.write(t),
  which: () => null,
  tracker: () => fake,
  reviewer: never,
  verifyResults: storedVerifyResults,
  runner: never,
  git: gitRunner,
  codeHost: never,
  readStdin: async () => "",
});
process.exitCode = code;
