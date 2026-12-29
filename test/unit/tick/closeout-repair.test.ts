import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { err } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { FinishCtx } from "../../../src/tick/done.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { applyStageProjections } from "../../../src/trackers/stage.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const COMMIT = "a".repeat(40);
const CLAIMED = "What: x. Why: y. How: z. Next: none.";
const STATES = [
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

function world() {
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
  expect(store.claimCloseout("A-1", "c", CLAIMED)).toBe("claimed");
  const run = async () => {
    const mod = await import("../../../src/tick/done.ts").catch(() => null);
    expect(mod?.finishLanded).toBeDefined();
    await mod?.finishLanded(ctx, clock, "p");
  };
  /** The poll's projection pass: sends the stage the tracker lacks. */
  const project = () =>
    applyStageProjections({
      store,
      clock,
      logger: { log: () => {} },
      config,
      env: { HOME: dir, K: "k" },
      factory,
    });
  const errors = () => store.eventsOfKind("tick.error").map((e) => String(e.data.error));
  const posts = () => fake.calls.filter((c) => c.op === "comment").length;
  const state = () => fake.cards.get("A-1")?.state.name;
  return { fake, store, run, project, errors, posts, state };
}

describe("closeout repair", () => {
  test("a claim the tracker lacks is posted once, read back and finished", async () => {
    const w = world();
    await w.run();
    expect(w.fake.comments.map((c) => c.body)).toEqual([CLAIMED]);
    expect(w.state()).toBe("Done");
    expect(w.errors()).toEqual([]);
    await w.run();
    expect(w.posts()).toBe(1);
  });

  test("a second pass makes no comment call and finishes when the text is present", async () => {
    const w = world();
    w.fake.failOps.add("setState");
    await w.run();
    expect(w.posts()).toBe(1);
    w.fake.failOps.clear();
    await w.run();
    await w.project();
    expect(w.posts()).toBe(1);
    expect(w.state()).toBe("Done");
  });

  test("a claim already in the tracker causes no repair post", async () => {
    const w = world();
    w.fake.comments.push({ id: "A-1", body: CLAIMED });
    await w.run();
    expect(w.posts()).toBe(0);
    expect(w.state()).toBe("Done");
  });

  test("a rejected repair post is returned and retried on the next pass", async () => {
    const w = world();
    const claims = () => w.store.cardEvents("A-1").filter((e) => e.kind === "card.closeout").length;
    w.fake.failOps.add("comment");
    w.fake.failOnlyWith = { kind: "request-failed", detail: "post rejected" };
    await w.run();
    expect(w.errors()).toHaveLength(1);
    expect(w.errors()[0]).toContain("post rejected");
    expect(w.posts()).toBe(1);
    expect(w.state()).toBe("In Review");
    await w.run();
    expect(w.posts()).toBe(2);
    expect(w.errors()).toHaveLength(2);
    w.fake.failOps.clear();
    await w.run();
    expect(w.posts()).toBe(3);
    expect(w.fake.comments.map((c) => c.body)).toEqual([CLAIMED]);
    expect(w.state()).toBe("Done");
    expect(claims()).toBe(1);
  });

  test("a post that is not visible yet is not posted again", async () => {
    const w = world();
    const real = w.fake.card.bind(w.fake);
    let hidden = true;
    w.fake.card = async (id) => {
      const res = await real(id);
      return hidden && w.posts() > 0 && res.ok
        ? { ...res, value: { ...res.value, comments: [] } }
        : res;
    };
    await w.run();
    expect(w.state()).toBe("In Review");
    expect(w.errors()).toHaveLength(1);
    expect(w.errors()[0]).toContain("not found in the tracker");
    await w.run();
    expect(w.posts()).toBe(1);
    expect(w.errors()).toHaveLength(2);
    expect(w.state()).toBe("In Review");
    hidden = false;
    await w.run();
    expect(w.posts()).toBe(1);
    expect(w.state()).toBe("Done");
  });

  test("a failed tracker read makes no repair post", async () => {
    const w = world();
    const real = w.fake.card.bind(w.fake);
    let reads = 0;
    w.fake.card = async (id) => {
      reads += 1;
      return reads === 2 ? err({ kind: "request-failed", detail: "read down" }) : real(id);
    };
    await w.run();
    expect(w.posts()).toBe(0);
    expect(w.errors()).toHaveLength(1);
    expect(w.errors()[0]).toContain("read down");
  });

  test("a failed move after the repair post retries only the move", async () => {
    const w = world();
    w.fake.failOps.add("setState");
    await w.run();
    expect(w.errors()).toHaveLength(1);
    w.fake.failOps.clear();
    await w.run();
    await w.project();
    expect(w.posts()).toBe(1);
    expect(w.state()).toBe("Done");
  });
});
