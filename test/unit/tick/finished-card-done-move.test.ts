import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import type { FinishCtx } from "../../../src/tick/done.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { applyStageProjections } from "../../../src/trackers/stage.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const COMMIT = "c".repeat(40);
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const TOKENS = {
  input_tokens: 0,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  output_tokens: 0,
};

type Opts = {
  cache?: string;
  tracker?: string;
  landed?: boolean;
  finished?: boolean;
  verdict?: "PASS" | "FAIL" | null;
  /** The commit the PASS verdict is stored for; the landed commit when unset. */
  verdictCommit?: string;
};

function world(o: Opts = {}) {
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
  fake.put("A-1", o.tracker ?? "In Review");
  const id = STATES.find((s) => s.name === (o.cache ?? "In Review"));
  store.upsertTrackerCard({
    connection: "c",
    linear_id: LinearId.parse("A-1"),
    title: "t",
    state_id: id?.id ?? "",
    state_name: o.cache ?? "In Review",
    url: "u",
    refreshed_at: clock.now(),
  });
  store.upsertTrackerCard({
    connection: "c",
    linear_id: LinearId.parse("A-2"),
    title: "other",
    state_id: "s-review",
    state_name: "In Review",
    url: "u",
    refreshed_at: clock.now(),
  });
  const ctx: FinishCtx = {
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    config,
    env: { HOME: dir },
    tracker: fakeFactory({ c: fake }).factory,
    store,
    failed: false,
    tally: newTally(),
  };
  if (o.landed !== false) {
    store.appendEvent("card.landed", { card: "A-1", connection: "c" });
    store.recordLanding(CardId.parse("A-1"), COMMIT);
  }
  if (o.finished !== false) store.appendEvent("card.finished", { card: "A-1", connection: "c" });
  const verdict = o.verdict === undefined ? "PASS" : o.verdict;
  if (verdict !== null) {
    store.recordPmvVerdict(
      {
        card_id: CardId.parse("A-1"),
        commit_sha: o.verdictCommit ?? COMMIT,
        verdict,
        criteria: JSON.stringify([{ n: 1, verdict, evidence: "e" }]),
      },
      TOKENS,
    );
  }
  const run = async () => {
    const mod = await import("../../../src/tick/done.ts").catch(() => null);
    expect(mod?.finishLanded).toBeDefined();
    await mod?.finishLanded(ctx, clock, "p");
  };
  const moves = () => fake.calls.filter((c) => c.op === "setState");
  const cached = () => store.listTrackerCards().find((c) => c.linear_id === "A-1")?.state_name;
  return {
    fake,
    run,
    moves,
    cached,
    store,
    config,
    dir,
    factory: fakeFactory({ c: fake }).factory,
  };
}

test("a finished card cached at In Review is moved to Done once", async () => {
  const w = world();
  await w.run();
  expect(w.moves()).toEqual([{ op: "setState", id: "A-1", stateId: "s-done" }]);
  expect(w.cached()).toBe("Done");
  await w.run();
  expect(w.moves()).toHaveLength(1);
});

test("a card cached at Done is not moved", async () => {
  const w = world({ cache: "Done", tracker: "In Review" });
  await w.run();
  expect(w.moves()).toEqual([]);
});

test("a finished card already cached Done does not recheck its landing", async () => {
  const w = world({ cache: "Done" });
  const original = w.store.landingCommit.bind(w.store);
  let calls = 0;
  w.store.landingCommit = (card) => {
    calls++;
    return original(card);
  };
  await w.run();
  expect(calls).toBe(0);
});

test("a card the tracker already shows as Done is still moved by devd's own stage", async () => {
  const w = world({ cache: "In Review", tracker: "Done" });
  await w.run();
  expect(w.store.cardStage("A-1")).toBe("done");
  expect(w.moves()).toHaveLength(1);
  expect(w.cached()).toBe("Done");
});

const NO_MOVE: [string, Opts][] = [
  ["a failing post-merge check", { verdict: "FAIL" }],
  ["no post-merge check", { verdict: null }],
  ["only a passing pre-merge check", { verdictCommit: "d".repeat(40) }],
  ["no card.finished event", { finished: false }],
  ["not landed", { landed: false }],
];

test.each(NO_MOVE)("a card with %s gets no move call", async (_name, o) => {
  const w = world(o);
  // Rule 4 moves a landed card that has no card.finished event, after its closeout; a
  // failing comment stubs that path out, so only the repair pass can make a move call.
  w.fake.failOps.add("comment");
  await w.run();
  expect(w.moves()).toEqual([]);
});

test("a failed send keeps the stored stage, does not throw and is sent by the projection", async () => {
  const w = world();
  w.fake.failOps.add("setState");
  await w.run();
  expect(w.moves()).toHaveLength(1);
  expect(w.cached()).toBe("In Review");
  expect(w.store.cardStage("A-1")).toBe("done");
  expect(w.store.cardTrackerRow("A-1")?.written_stage).toBe("in_review");
  w.fake.failOps.delete("setState");
  const warnings = await applyStageProjections({
    store: w.store,
    clock: new FakeClock(1_800_000_000_000),
    logger: { log: () => {} },
    config: w.config,
    env: { HOME: w.dir, K: "k" },
    factory: w.factory,
  });
  expect(warnings).toEqual([]);
  expect(w.moves()).toHaveLength(2);
  expect(w.cached()).toBe("Done");
});
