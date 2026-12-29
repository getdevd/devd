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

const COMMIT = "a".repeat(40);
const POSTED = "What: a `fix` for [unit] checks.\n\nWhy: x_y *z*\nHow: y\nNext: none";
const STATES = [
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

function world(comments: string[], claimText: string | undefined) {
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
  const { factory } = fakeFactory({ c: fake });
  const ctx: FinishCtx = {
    config,
    env: { HOME: dir },
    tracker: factory,
    store,
    failed: false,
    tally: newTally(),
  };
  fake.put("A-1", "In Review", "Add the thing", "## Goal\n\nMake it work.\n");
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
  expect(store.claimCloseout("A-1", "c", claimText)).toBe("claimed");
  for (const body of comments) fake.comments.push({ id: "A-1", body });
  const run = async () => {
    const mod = await import("../../../src/tick/done.ts").catch(() => null);
    expect(mod?.finishLanded).toBeDefined();
    await mod?.finishLanded(ctx, clock, "p");
  };
  const errors = () => store.eventsOfKind("tick.error").map((e) => String(e.data.error));
  const posts = () => fake.calls.filter((c) => c.op === "comment").length;
  return { fake, store, run, errors, posts };
}

const HAND = "What: a hand-written closeout.\nWhy: x\nHow: y\nNext: none";

describe("closeout of a claim with no text", () => {
  test("a comment that starts with What: is found; nothing is posted", async () => {
    const w = world([HAND], undefined);
    await w.run();
    expect(w.errors()).toEqual([]);
    expect(w.posts()).toBe(0);
    expect(w.fake.cards.get("A-1")?.state.name).toBe("Done");
  });

  test("a comment that does not start with What: is not found", async () => {
    const w = world(["Done: a note.\nWhat: later"], undefined);
    await w.run();
    expect(w.errors()).toHaveLength(1);
    expect(w.fake.cards.get("A-1")?.state.name).not.toBe("Done");
  });

  test("a card with no comment is not found", async () => {
    const w = world([], undefined);
    await w.run();
    expect(w.errors()).toHaveLength(1);
  });
});

describe("closeout of a claim with text", () => {
  test("a hand-written What: comment of other words is not found, so the text is posted", async () => {
    const w = world([HAND], POSTED);
    await w.run();
    expect(w.posts()).toBe(1);
  });

  test("an equal comment is found", async () => {
    const w = world([POSTED], POSTED);
    await w.run();
    expect(w.errors()).toEqual([]);
    expect(w.fake.cards.get("A-1")?.state.name).toBe("Done");
  });
});
