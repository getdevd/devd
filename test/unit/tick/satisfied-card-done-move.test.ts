import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { finishLanded } from "../../../src/tick/done.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const COMMIT = "d".repeat(40);
const STATES = [
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

function world() {
  const dir = tempDir();
  const path = join(dir, "linear.key");
  writeFileSync(path, "sentinel-linear-key\n");
  const config: Config = {
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { p: { repo: "/r", connection: "c" } },
    linear: { key_file: path },
  };
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  fake.put("A-1", "In Review");
  store.upsertTrackerCard({
    connection: "c",
    linear_id: LinearId.parse("A-1"),
    title: "Add the thing",
    state_id: "s-review",
    state_name: "In Review",
    url: "u",
    refreshed_at: clock.now(),
  });
  const ctx = {
    config,
    env: { HOME: dir },
    tracker: fakeFactory({ c: fake }).factory,
    store,
    failed: false,
    tally: newTally(),
  };
  return { fake, store, clock, run: () => finishLanded(ctx, clock, "p") };
}

test("a card that finished as already satisfied gets one closeout and moves to Done", async () => {
  const w = world();
  w.store.appendEvent("card.done", { card: "A-1", session: null, satisfied: COMMIT });
  await w.run();
  const comments = w.fake.calls.filter((c) => c.op === "comment");
  expect(comments).toHaveLength(1);
  expect(JSON.stringify(comments)).toContain(COMMIT.slice(0, 12));
  expect(w.fake.calls.filter((c) => c.op === "setState")).toEqual([
    { op: "setState", id: "A-1", stateId: "s-done" },
  ]);
  await w.run();
  expect(w.fake.calls.filter((c) => c.op === "setState")).toHaveLength(1);
  expect(w.fake.calls.filter((c) => c.op === "comment")).toHaveLength(1);
});

test("a card that landed normally is left to the landing rules", async () => {
  const w = world();
  w.store.appendEvent("card.done", { card: "A-1", session: null });
  await w.run();
  expect(w.fake.calls.filter((c) => c.op === "setState")).toEqual([]);
});
