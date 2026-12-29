import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import type { FinishCtx } from "../../../src/tick/done.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const COMMIT = "b".repeat(40);
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

function world(state: string) {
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
  fake.put("A-1", state);
  const ctx: FinishCtx = {
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    config,
    env: { HOME: dir },
    tracker: fakeFactory({ c: fake }).factory,
    store,
    failed: false,
    tally: newTally(),
  };
  // The card's own stage, as the review and the ship left it (or the poll's Done).
  store.setCardStage("A-1", "todo", state === "Done" ? "done" : "in_review", "seed");
  store.setWrittenStage("A-1", state === "Done" ? "done" : "in_review");
  store.appendEvent("card.landed", { card: "A-1", connection: "c" });
  store.recordLanding(CardId.parse("A-1"), COMMIT);
  store.recordPmvVerdict(
    {
      card_id: CardId.parse("A-1"),
      commit_sha: COMMIT,
      verdict: "PASS",
      criteria: JSON.stringify([{ n: 1, verdict: "PASS", evidence: "e" }]),
    },
    { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
  );
  const run = async () => {
    const mod = await import("../../../src/tick/done.ts").catch(() => null);
    expect(mod?.finishLanded).toBeDefined();
    await mod?.finishLanded(ctx, clock, "p");
  };
  /** The stage moves after the seed. */
  const moved = () => store.eventsOfKind("card.moved").filter((e) => e.data.cause !== "seed");
  return { fake, store, run, moved };
}

test("the move to Done appends one card.moved event with the landed commit", async () => {
  const w = world("In Review");
  await w.run();
  expect(w.moved().map((e) => e.data)).toEqual([
    {
      card: "A-1",
      state: "done",
      from: "in_review",
      actor: "tick",
      cause: "finishCard",
      connection: "c",
      commit: COMMIT,
    },
  ]);
  expect(w.store.eventsOfKind("card.finished").map((e) => e.data)).toEqual([
    { card: "A-1", connection: "c", commit: COMMIT },
  ]);
});

test("a card that is Done already gets card.finished and no card.moved", async () => {
  const w = world("Done");
  await w.run();
  expect(w.moved()).toEqual([]);
  expect(w.store.eventsOfKind("card.finished")).toHaveLength(1);
});

test("a failed send of Done keeps the stored stage, writes no finish and is an error", async () => {
  const w = world("In Review");
  w.fake.failOps.add("setState");
  await w.run();
  expect(w.moved()).toHaveLength(1);
  expect(w.store.cardStage("A-1")).toBe("done");
  expect(w.store.cardTrackerRow("A-1")?.written_stage).toBe("in_review");
  expect(w.store.eventsOfKind("card.finished")).toEqual([]);
  expect(w.store.eventsOfKind("tick.act").map((e) => e.data.key)).toEqual(["fail:A-1:done"]);
  const errors = w.store.eventsOfKind("tick.error");
  expect(errors).toHaveLength(1);
  expect(String(errors[0]?.data.error)).toContain("the fake tracker is down");
});
