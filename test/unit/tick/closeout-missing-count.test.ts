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
const DAY = 24 * 60 * 60 * 1000;
const CLAIMED = "What: x. Why: y. How: z. Next: none.";
const STATES = [
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

function world(cards: readonly string[] = ["A-1"]) {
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
  const dbPath = join(dir, "devd.db");
  const fake = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: fake });
  const open = () => {
    const opened = Store.open(dbPath, clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    return opened.value;
  };
  let store = open();
  for (const id of cards) {
    fake.put(id, "Done", "Add the thing", "## Goal\n\nMake it work.\n");
    store.setCardStage(id, store.cardStage(id), "done", "seed", { connection: "c" });
    store.appendEvent("card.landed", { card: id, connection: "c" });
    store.recordLanding(CardId.parse(id), COMMIT);
    store.recordPmvVerdict(
      {
        card_id: CardId.parse(id),
        commit_sha: COMMIT,
        verdict: "PASS",
        criteria: JSON.stringify([{ n: 1, verdict: "PASS", evidence: "e" }]),
      },
      { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
    );
    expect(store.claimCloseout(id, "c", CLAIMED)).toBe("claimed");
    store.markCloseoutPosted(id, "c");
  }
  const run = async () => {
    const mod = await import("../../../src/tick/done.ts").catch(() => null);
    expect(mod?.finishLanded).toBeDefined();
    const ctx: FinishCtx = {
      config,
      env: { HOME: dir },
      tracker: factory,
      store,
      failed: false,
      tally: newTally(),
    };
    await mod?.finishLanded(ctx, clock, "p");
    // The passes here are a day apart, so a card whose closeout is missing is read on each.
    clock.advance(DAY);
  };
  const passes = async (n: number) => {
    for (let i = 0; i < n; i++) await run();
  };
  const reopen = () => {
    store.close();
    store = open();
  };
  const errors = (card = "A-1") =>
    store.eventsOfKind("tick.error").filter((e) => e.data.card === card).length;
  const missing = (card = "A-1") =>
    store.eventsOfKind("card.closeout-missing").filter((e) => e.data.card === card);
  const setState = (card: string, name: string) => {
    // The card's own stage follows: a card put back In Review is no longer Done.
    store.setCardStage(
      card,
      store.cardStage(card),
      name === "Done" ? "done" : "in_review",
      "test",
      {
        connection: "c",
      },
    );
    const c = fake.cards.get(card);
    if (c) fake.cards.set(card, { ...c, state: { ...c.state, name } });
  };
  return { fake, run, passes, reopen, errors, missing, setState, store: () => store };
}

describe("missing closeout on a Done card", () => {
  test("pass 1 writes tick.error and the event, later passes nothing", async () => {
    const w = world();
    for (let pass = 1; pass <= 8; pass++) {
      await w.run();
      expect(w.errors()).toBe(1);
      expect(w.missing()).toHaveLength(1);
    }
    expect(w.missing()[0]?.data.card).toBe("A-1");
  });

  test("a found closeout clears the count", async () => {
    const w = world();
    await w.passes(8);
    w.fake.comments.push({ id: "A-1", body: CLAIMED });
    await w.run();
    expect(w.errors()).toBe(1);
    w.fake.comments.length = 0;
    w.store().appendEvent("card.landed", { card: "A-1", connection: "c" });
    // The new landing has its own closeout: claimed and posted, and the tracker lacks it.
    expect(w.store().claimCloseout("A-1", "c", CLAIMED)).toBe("claimed");
    w.store().markCloseoutPosted("A-1", "c");
    await w.passes(3);
    expect(w.errors()).toBe(2);
    expect(w.missing()).toHaveLength(2);
  });

  test("a card that is not Done writes tick.error on every pass", async () => {
    const w = world();
    w.setState("A-1", "In Review");
    await w.passes(8);
    expect(w.errors()).toBe(8);
    expect(w.missing()).toHaveLength(0);
  });

  test("two Done cards keep separate counts", async () => {
    const w = world(["A-1", "A-2"]);
    await w.passes(4);
    expect(w.errors("A-1")).toBe(1);
    w.fake.comments.length = 0;
    w.setState("A-2", "In Review");
    await w.run();
    w.setState("A-2", "Done");
    const before = w.errors("A-2");
    await w.run();
    expect(w.errors("A-2")).toBe(before + 1);
    expect(w.errors("A-1")).toBe(1);
  });

  test("the count and the event survive a rebuilt tick over the same database", async () => {
    const w = world();
    await w.passes(3);
    w.reopen();
    await w.passes(5);
    expect(w.errors()).toBe(1);
    expect(w.missing()).toHaveLength(1);
  });

  test("a tracker read failure does not advance the count", async () => {
    const w = world();
    await w.passes(2);
    w.fake.failOps.add("card");
    await w.passes(3);
    expect(w.errors()).toBe(4);
    w.fake.failOps.clear();
    await w.run();
    expect(w.errors()).toBe(4);
    expect(w.missing()).toHaveLength(1);
    await w.run();
    expect(w.errors()).toBe(4);
  });

  test("suppressed passes make the same reads as the first passes", async () => {
    const w = world();
    const reads: string[][] = [];
    for (let i = 0; i < 8; i++) {
      const from = w.fake.calls.length;
      await w.run();
      reads.push(w.fake.calls.slice(from).map((c) => c.op));
    }
    expect(reads[0]).toEqual(["card"]);
    for (const pass of reads) expect(pass).toEqual(["card"]);
  });

  test("Done, not Done, Done: the not-Done pass clears the count", async () => {
    const w = world();
    await w.passes(5);
    expect(w.errors()).toBe(1);
    w.setState("A-1", "In Review");
    await w.run();
    expect(w.errors()).toBe(2);
    w.setState("A-1", "Done");
    await w.passes(3);
    expect(w.errors()).toBe(3);
    await w.run();
    expect(w.errors()).toBe(3);
  });
});
