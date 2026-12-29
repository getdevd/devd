import { describe, expect, test } from "bun:test";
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
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

function world(title: string) {
  const dir = tempDir();
  const path = join(dir, "linear.key");
  writeFileSync(path, "k\n");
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
  fake.put("A-1", "In Review", title, "## Goal\n\nShip it.\n");
  const { factory } = fakeFactory({ c: fake });
  const told: (readonly string[])[] = [];
  const down = { on: false, throws: false };
  const ctx: FinishCtx = {
    config,
    env: { HOME: dir },
    tracker: factory,
    store,
    failed: false,
    tally: newTally(),
    tell: async (argv) => {
      if (down.throws) throw new Error("cut off");
      if (down.on) return { exitCode: 1, stdout: "", stderr: "down" };
      told.push(argv);
      store.addMessage({
        kind: "owner-line",
        type: "message",
        from: "owner",
        to: "em",
        text: argv[2] ?? "",
      });
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };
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
  return { told, run, store, down };
}

describe.each([
  ["a card", "Add the thing"],
  ["a version bump card", "Release 0.8.80"],
])("the EM notice of %s", (_name, title) => {
  test("one notice through tell, naming the card; a second pass adds none", async () => {
    const w = world(title);
    await w.run();
    expect(w.told).toHaveLength(1);
    expect(w.told[0]?.[0]).toBe("tell");
    expect(w.told[0]?.[1]).toBe("em");
    expect(w.told[0]?.[2]).toContain("A-1");
    await w.run();
    await w.run();
    expect(w.told).toHaveLength(1);
  });
});

test("a failed tell is tried again on the next pass and then sent once", async () => {
  const w = world("Add the thing");
  w.down.on = true;
  await w.run();
  expect(w.told).toHaveLength(0);
  w.down.on = false;
  await w.run();
  await w.run();
  expect(w.told).toHaveLength(1);
});

test("a throw before the send leaves no marker, so the next pass sends", async () => {
  const w = world("Add the thing");
  w.down.throws = true;
  await w.run();
  expect(w.told).toHaveLength(0);
  expect(w.store.cardEvents("A-1").some((e) => e.kind === "card.em-notified")).toBe(false);
  w.down.throws = false;
  await w.run();
  expect(w.told).toHaveLength(1);
});

const doneOutcome = (store: Store) =>
  store.recordOutcome({
    outcome_id: "o-1",
    card: "A-1",
    session_id: null,
    attempt: null,
    form: "done",
    data: { card: "A-1", summary: "s" },
    reason: "done",
  });
const emEvents = (store: Store) =>
  store.cardEvents("A-1").filter((e) => e.kind === "card.em-notified");
const emTells = (store: Store) => store.messagesOf(["em"]);

test("the finish step after the done path sends no second notice", async () => {
  const w = world("Add the thing");
  doneOutcome(w.store);
  await w.run();
  expect(w.told).toHaveLength(0);
  expect(emEvents(w.store)).toHaveLength(1);
  expect(emTells(w.store)).toHaveLength(1);
});

test("the done path after the finish step sends no second notice", async () => {
  const w = world("Add the thing");
  await w.run();
  expect(w.told).toHaveLength(1);
  doneOutcome(w.store);
  expect(emEvents(w.store)).toHaveLength(1);
  expect(emTells(w.store)).toHaveLength(1);
});
