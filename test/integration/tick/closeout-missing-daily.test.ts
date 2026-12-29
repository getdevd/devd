import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { type FinishCtx, finishLanded } from "../../../src/tick/done.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { sharedReads } from "../../../src/trackers/shared-reads.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const COMMIT = "a".repeat(40);
const HOUR = 60 * 60 * 1000;
const START = 1_800_000_000_000;
const CLAIMED = "What: x. Why: y. How: z. Next: none.";
const USAGE = { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 };
const STATES = [
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

/**
 * Landed cards whose check passed and whose posted closeout the tracker lacks. Each pass
 * opens the database again and builds a new tracker, as a new `devd poll` process does.
 */
function world() {
  const dir = tempDir();
  const keyPath = join(dir, "linear.key");
  writeFileSync(keyPath, "k\n");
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
    linear: { key_file: keyPath },
  };
  const clock = new FakeClock(START);
  const dbPath = join(dir, "devd.db");
  const fake = new FakeTracker(STATES);
  const withStore = async <T>(body: (s: Store) => T | Promise<T>): Promise<T> => {
    const opened = Store.open(dbPath, clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    try {
      return await body(opened.value);
    } finally {
      opened.value.close();
    }
  };
  const land = (card: string, missing: boolean, state = "Done") =>
    withStore((s) => {
      fake.put(card, state);
      // The card's own stage is what the finish step reads.
      s.setCardStage(card, s.cardStage(card), state === "Done" ? "done" : "in_review", "seed", {
        connection: "c",
      });
      s.appendEvent("card.landed", { card, connection: "c" });
      s.recordLanding(CardId.parse(card), COMMIT);
      s.recordPmvVerdict(
        {
          card_id: CardId.parse(card),
          commit_sha: COMMIT,
          verdict: "PASS",
          criteria: JSON.stringify([{ n: 1, verdict: "PASS", evidence: "e" }]),
        },
        USAGE,
      );
      expect(s.claimCloseout(card, "c", CLAIMED)).toBe("claimed");
      s.markCloseoutPosted(card, "c");
      if (missing) s.appendEvent("card.closeout-missing", { card, connection: "c" });
    });
  /** One pass at `at`; returns the cards it read, each once. */
  const passAt = (at: number) => {
    clock.advance(at - clock.now());
    return withStore(async (store) => {
      const ctx: FinishCtx = {
        config,
        env: { HOME: dir },
        tracker: sharedReads(fakeFactory({ c: fake }).factory),
        store,
        failed: false,
        tally: newTally(),
      };
      const from = fake.calls.length;
      await finishLanded(ctx, clock, "p");
      return [
        ...new Set(fake.calls.slice(from).flatMap((c) => (c.op === "card" ? [c.id] : []))),
      ].sort();
    });
  };
  return { fake, land, passAt };
}

describe("a Done card whose closeout is recorded missing", () => {
  test("is read on the first pass, not 23 hours later, and again after 24 hours", async () => {
    const w = world();
    await w.land("A-1", true);
    expect(await w.passAt(START)).toEqual(["A-1"]);
    expect(await w.passAt(START + 23 * HOUR)).toEqual([]);
    expect(await w.passAt(START + 24 * HOUR)).toEqual(["A-1"]);
    expect(await w.passAt(START + 47 * HOUR)).toEqual([]);
  });

  test("a failed read counts as the day's read", async () => {
    const w = world();
    await w.land("A-1", true);
    w.fake.failOps.add("card");
    expect(await w.passAt(START)).toEqual(["A-1"]);
    w.fake.failOps.clear();
    expect(await w.passAt(START + HOUR)).toEqual([]);
    expect(await w.passAt(START + 24 * HOUR)).toEqual(["A-1"]);
  });

  test("a card without that event is read every pass", async () => {
    const w = world();
    await w.land("A-1", true);
    // Not Done, so its misses are never counted: it never gets the event.
    await w.land("A-2", false, "In Review");
    expect(await w.passAt(START)).toEqual(["A-1", "A-2"]);
    expect(await w.passAt(START + 1)).toEqual(["A-2"]);
    expect(await w.passAt(START + 23 * HOUR)).toEqual(["A-2"]);
    expect(await w.passAt(START + 24 * HOUR)).toEqual(["A-1", "A-2"]);
  });
});
