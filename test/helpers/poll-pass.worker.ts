/**
 * One `pollOnce` pass in its own process, on the store at `argv[2]`, for project `p1` on
 * connection `c1` with a scripted tracker. Prints the follow-ups told in the pass.
 */

import type { Config } from "../../src/core/config.ts";
import { Store } from "../../src/core/store.ts";
import { pollOnce } from "../../src/poll/poll.ts";
import { FakeTracker, fakeFactory } from "./fake-tracker.ts";
import { realClock } from "./race.ts";

const config: Config = {
  connections: {
    c1: {
      kind: "linear",
      workspace: "w",
      team: "A",
      api_key_env: "KEY_C1",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { p1: { repo: "/r/o/one", connection: "c1" } },
};
const states = ["Backlog", "Todo", "In Progress", "In Review", "Done"].map((name) => ({
  id: name,
  name,
}));

const opened = Store.open(Bun.argv[2] ?? "", realClock);
if (!opened.ok) throw new Error(opened.error.kind);
const report = await pollOnce({
  store: opened.value,
  clock: realClock,
  config,
  env: { KEY_C1: "k" },
  tracker: fakeFactory({ c1: new FakeTracker(states) }).factory,
});
opened.value.close();
process.stdout.write(`told ${report.projects[0]?.followups.told}\n`);
