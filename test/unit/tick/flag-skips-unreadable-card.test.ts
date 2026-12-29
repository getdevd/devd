import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { err } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { closeoutHandoff } from "../../../src/tick/finish.ts";
import { landedNoVerifier } from "../../../src/tick/landed-stuck.ts";
import { type FlagWritten, newTally, type TickCtx } from "../../../src/tick/pass.ts";
import type { TrackerError } from "../../../src/trackers/tracker.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const CONN = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
} satisfies Connection;

/** A tracker whose card read fails with a request error, as an outage does. */
class Down extends FakeTracker {
  override card() {
    const failure: TrackerError = { kind: "request-failed", detail: "network down" };
    return Promise.resolve(err(failure));
  }
}

/** One landed card, 40 minutes old, with no closeout; both rules run once. */
async function flagsOf(tracker: "present" | "missing" | "down" | "deleted") {
  const dir = tempDir();
  const clock = new FakeClock(1_800_000_000_000);
  const fake = tracker === "down" ? new Down(STATES) : new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: fake });
  const config: Config = {
    connections: { c: CONN },
    projects: { p: { repo: "/r", connection: "c" } },
  };
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  if (tracker === "present") fake.put("A-1", "In Progress", "A-1", "");
  store.appendEvent("card.landed", { card: "A-1", connection: "c", commit: "abc" });
  if (tracker === "deleted")
    store.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse("A-1"),
      title: "A-1",
      state_id: "s-progress",
      state_name: "In Progress",
      url: "u",
      refreshed_at: clock.now(),
    });
  clock.advance(40 * 60_000);
  const never = async (): Promise<never> => {
    throw new Error("no such call");
  };
  const ctx: TickCtx = {
    config,
    env: { K: "k" },
    tracker: factory,
    store,
    unlocked: (body) => body(),
    lockLost: null,
    life: { store, clock, runner: new StubRunner(), lockDir: dir, rolesDir: dir },
    version: "0",
    seams: { scan: never, raiseCap: never, spawn: never, worker: { live: never, stopUnit: never } },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    escalation: { to: ["tl", "em", "owner"], afterTicks: 3, noticesPerHour: 1000 },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const flags: FlagWritten[] = [];
  await closeoutHandoff(ctx, "p", flags);
  const closeout = flags.length;
  await landedNoVerifier(ctx, "p", flags);
  return { closeout, verifier: flags.length - closeout };
}

test("a landed card the tracker reports as not found gets neither flag", async () => {
  expect(await flagsOf("missing")).toEqual({ closeout: 0, verifier: 0 });
});

test("a landed card the tracker returns gets both flags", async () => {
  expect(await flagsOf("present")).toEqual({ closeout: 1, verifier: 1 });
});

test("a tracker error that is not not-found keeps both flags", async () => {
  expect(await flagsOf("down")).toEqual({ closeout: 1, verifier: 1 });
});

test("a card the tracker once returned and has since deleted: the closeout rule trusts the cached row, the verifier rule reads fresh", async () => {
  expect(await flagsOf("deleted")).toEqual({ closeout: 1, verifier: 0 });
});
