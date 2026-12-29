/**
 * One `devd improve apply` command in its own process, with a fake tracker. Usage:
 * bun improve-apply.worker.ts <home> <proposal-id> <project> <state-file>
 * The tracker writes each filed card to `<state-file>` as JSON, so the parent sees what
 * the process left behind, and appends a line to `<state-file>.creates` per filing.
 */

import { appendFileSync, writeFileSync } from "node:fs";
import { main } from "../../../src/cli/router.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker } from "../../helpers/fake-tracker.ts";
import { realClock } from "../../helpers/race.ts";

const [home = "", id = "", project = "", stateFile = ""] = Bun.argv.slice(2);
const fake = new FakeTracker([
  { id: "b1", name: "Backlog", type: "backlog" },
  { id: "t1", name: "Todo", type: "unstarted" },
  { id: "r1", name: "Ready", type: "unstarted" },
]);
const create = fake.createCard.bind(fake);
fake.createCard = async (input) => {
  appendFileSync(`${stateFile}.creates`, "1\n");
  const made = await create(input);
  return made;
};
const never = () => {
  throw new Error("never reached");
};
const code = await main(["improve", "apply", id, "--project", project], {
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
writeFileSync(
  stateFile,
  JSON.stringify(
    [...fake.cards.values()].map((c) => ({
      id: c.id,
      title: c.title,
      state: c.state.name,
      description: fake.descriptions.get(c.id) ?? "",
    })),
  ),
);
process.exitCode = code;
