/**
 * A blocker that the tracker shows Done but that devd landed and has not accepted is an open
 * dependency: no resume or groom wake names its dependent, and the ready list leaves it out.
 * A PASS for the blocker's landing meets the dependency again.
 */
import { describe, expect, test } from "bun:test";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import type { Store } from "../../../src/core/store.ts";
import { connectionOf } from "../../../src/tick/finish.ts";
import { listCards } from "../../../src/trackers/cards.ts";
import { M1, world } from "../../helpers/tl-wake-world.ts";

const COMMIT = "b".repeat(40);
const USAGE = { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 };

const land = (store: Store, card: string) => store.recordLanding(CardId.parse(card), COMMIT);
const pass = (store: Store, card: string) =>
  store.recordPmvVerdict(
    {
      card_id: CardId.parse(card),
      commit_sha: COMMIT,
      verdict: "PASS",
      criteria: JSON.stringify([{ n: 1, verdict: "PASS", evidence: "e" }]),
    },
    USAGE,
  );

describe("a Done blocker that devd landed and has not accepted", () => {
  test("names no resume wake for the blocked dependent until the blocker's PASS", async () => {
    const w = world();
    w.fake.put("A-9", "Done", "dep");
    land(w.store, "A-9");
    w.fake.put("A-1", "In Progress", "x", "", { blockedByCards: ["A-9"] });
    w.engineer("A-1", "blocked");
    expect(await w.pass(0)).toBeNull();
    pass(w.store, "A-9");
    expect(await w.pass(61)).toBe("A-1");
  });

  test("names no groom wake for a blocked backlog dependent until the blocker's PASS", async () => {
    const w = world();
    w.fake.put("A-9", "Done", "dep");
    land(w.store, "A-9");
    w.fake.put("A-1", "Backlog", "x", "", { ...M1, blockedByCards: ["A-9"] });
    expect(await w.pass(0)).toBeNull();
    pass(w.store, "A-9");
    expect(await w.pass(61)).toBe("A-1");
  });

  test("keeps the dependent off the ready list until the blocker's PASS", async () => {
    const w = world();
    w.fake.put("A-9", "Done", "dep");
    land(w.store, "A-9");
    w.fake.put("A-1", "Todo", "x", "", { blockedByCards: ["A-9"] });
    const open = connectionOf(w.ctx, "p");
    if (open === null) throw new Error("no connection");
    const cache = { store: w.store, clock: w.clock };
    const ready = async () => {
      const read = await listCards(cache, open, true);
      if (!read.ok) throw new Error(read.error.kind);
      return read.value.map((c) => c.id);
    };
    expect(await ready()).toEqual([]);
    pass(w.store, "A-9");
    expect(await ready()).toEqual([LinearId.parse("A-1")]);
  });

  test("control: a Done blocker with no landing is met as before", async () => {
    const w = world();
    w.fake.put("A-9", "Done", "dep");
    w.fake.put("A-1", "In Progress", "x", "", { blockedByCards: ["A-9"] });
    w.engineer("A-1", "blocked");
    expect(await w.pass(0)).toBe("A-1");
  });
});
