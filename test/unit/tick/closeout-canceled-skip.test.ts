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
  { id: "s-cancel", name: "Canceled", type: "canceled" },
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
    // The card's own stage follows the tracker state the test sets.
    const stage = name === "Canceled" ? "canceled" : name === "Done" ? "done" : "in_review";
    store.setCardStage(card, store.cardStage(card), stage, "test", { connection: "c" });
    const c = fake.cards.get(card);
    if (c) fake.cards.set(card, { ...c, state: { ...c.state, name } });
  };
  return { fake, run, passes, reopen, errors, missing, setState, store: () => store };
}

describe("closeout check of a Canceled card", () => {
  test("reads no comments and writes no tick.error over two passes", async () => {
    const w = world();
    w.setState("A-1", "Canceled");
    await w.passes(2);
    expect(w.errors()).toBe(0);
    expect(w.fake.calls.map((c) => c.op)).toEqual(["card", "card"]);
  });

  test("a Done card with a missing closeout writes one tick.error over two passes", async () => {
    const w = world();
    await w.passes(2);
    expect(w.errors()).toBe(1);
  });
});
