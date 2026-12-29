import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { bareIdCompat, setBareIdCompat } from "../../../src/core/card-namespaces.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { LOCAL_SUPERVISION } from "../../../src/sessions/local-supervisor.ts";
import { finishLanded } from "../../../src/tick/done.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const COMMIT = "d".repeat(40);
const KEY = "ws_A-1";
const STATES = [
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

let was = false;
beforeEach(() => {
  was = bareIdCompat();
  setBareIdCompat(false);
});
afterEach(() => setBareIdCompat(was));

function world() {
  const dir = tempDir();
  const path = join(dir, "linear.key");
  writeFileSync(path, "sentinel-linear-key\n");
  const config: Config = {
    connections: {
      c: {
        kind: "linear",
        workspace: "ws",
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
  // The stage row is keyed, as it is on a live store.
  store.setCardStage(KEY, "todo", "in_review", "seed");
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
  const sets = () => fake.calls.filter((c) => c.op === "setState");
  const comments = () => fake.calls.filter((c) => c.op === "comment");
  return { dir, store, sets, comments, run: () => finishLanded(ctx, clock, "p") };
}

describe("a satisfied card in a namespaced connection", () => {
  test("gets one closeout and one move to Done", async () => {
    const w = world();
    w.store.appendEvent("card.done", { card: KEY, session: null, satisfied: COMMIT });
    await w.run();
    expect(w.comments()).toHaveLength(1);
    expect(w.sets()).toEqual([{ op: "setState", id: "A-1", stateId: "s-done" }]);
    const moves = w.store
      .eventsOfKind("card.moved")
      .filter((e) => e.data.cause === "moveSatisfied");
    expect(moves).toHaveLength(1);
    expect(moves[0]?.data.card).toBe(KEY);
    await w.run();
    expect(w.sets()).toHaveLength(1);
    expect(w.comments()).toHaveLength(1);
  });

  test("is left when it has a landing", async () => {
    const w = world();
    w.store.appendEvent("card.done", { card: KEY, session: null, satisfied: COMMIT });
    w.store.recordLanding(CardId.parse(KEY), COMMIT);
    await w.run();
    expect(w.sets()).toEqual([]);
    expect(w.comments()).toEqual([]);
  });

  test("is left when a local supervisor session runs it", async () => {
    const w = world();
    w.store.appendEvent("card.done", { card: KEY, session: null, satisfied: COMMIT });
    const id = crypto.randomUUID();
    w.store.insertSession({
      session_id: id,
      name: `eng:${KEY}`,
      role: "engineer",
      card_id: KEY,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: w.dir,
      status: "running",
      started_at: 1_000,
    });
    w.store.appendEvent(LOCAL_SUPERVISION, { session: id, card: KEY, project: "p" });
    await w.run();
    expect(w.sets()).toEqual([]);
    expect(w.comments()).toEqual([]);
  });

  test("is left when its card.done has no satisfied field", async () => {
    const w = world();
    w.store.appendEvent("card.done", { card: KEY, session: null });
    await w.run();
    expect(w.sets()).toEqual([]);
  });
});
