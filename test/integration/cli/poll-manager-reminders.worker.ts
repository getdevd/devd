/** One complete poll, sharing its fake pane and store with another poll process. */
import { readFileSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { realProbe } from "../../../src/cli/probe.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { FakeTracker } from "../../helpers/fake-tracker.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { boxOf, EMPTY, STREAMING } from "../../helpers/pane-fixtures.ts";
import { awaitStart, waitForFile } from "../../helpers/race.ts";

const [barrier, index, home, id, now, freeGib] = Bun.argv.slice(2);
if (!barrier || !index || !home || !id || !now) throw new Error("missing arguments");
// The free space the poll reads, so the host disk never adds a disk-low message. Default: 100 GiB.
const freeBytes = Number(freeGib ?? "100") * 2 ** 30;
const clock = new FakeClock(Number(now));
const runner = new FakeSessionRunner(async () => {
  throw new Error("unexpected session command");
});
runner.statusOf.set(id, ok("running"));
const paneFile = join(home, "pane.txt");
const pane = runner.pane.bind(runner);
let overlapping = false;
runner.pane = async (ref, lines, opts) => {
  runner.panes.set(id, readFileSync(paneFile, "utf8"));
  return pane(ref, lines, opts);
};
const send = runner.sendKeys.bind(runner);
runner.sendKeys = async (ref, keys) => {
  const result = await send(ref, keys);
  writeFileSync(
    paneFile,
    typeof keys === "object" ? boxOf(keys.text) : keys === "Enter" ? STREAMING : EMPTY,
  );
  return result;
};
let modelCalls = 0;
runner.once = async () => {
  modelCalls++;
  throw new Error("unexpected model call");
};
let errors = "";
const tracker = new FakeTracker([{ id: "todo", name: "Todo" }]);
const states = tracker.states.bind(tracker);
let firstPollRead = true;
tracker.states = async () => {
  if (firstPollRead) {
    firstPollRead = false;
    // Both pollOnce calls reach the tracker after storing reminders, before either can finish.
    writeFileSync(join(barrier, `poll-read-${index}`), "ready");
    await waitForFile(join(barrier, `poll-read-${index === "0" ? "1" : "0"}`), 5_000);
    overlapping = true;
    // Keep the second poll in pollOnce until the first completes its tick.
    if (index === "1") await waitForFile(join(barrier, "first-done"), 10_000);
  }
  return states();
};
const deps = {
  ...depsFor(
    {
      home,
      clock,
      env: { DEVD_HOME: join(home, ".devd"), K1: "test", DEVD_TEST_POLL_LOCK: "off" },
    },
    () => {},
    (t) => {
      errors += t;
    },
  ),
  probe: { ...realProbe, freeDiskBytes: () => freeBytes },
  runner: () => runner,
  tracker: () => tracker,
};
awaitStart(barrier, index);
const code = await main(["poll"], deps);
if (index === "0") writeFileSync(join(barrier, "first-done"), "done");
writeSync(
  1,
  JSON.stringify({
    code,
    errors,
    overlapping,
    modelCalls,
    interactions:
      runner.reads.filter(
        (r) => r.sessionId === id && ["pane", "activity", "idle"].includes(r.verb),
      ).length + runner.keysCalls.length,
    typed: runner.keysCalls.filter((k) => typeof k === "object").length,
    entered: runner.keysCalls.filter((k) => k === "Enter").length,
    starts: runner.specs.length + runner.resumes.length + runner.detached.length,
  }),
);
