import { describe, expect, test } from "bun:test";
import type { RankKey } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import * as cards from "../../../src/trackers/cards.ts";
import * as rank from "../../../src/trackers/rank.ts";

type Card = Parameters<typeof rank.compareCards>[0];

const card = (id: string, over: Partial<Card> = {}): Card => ({
  id: LinearId.parse(`MOX-${id}`),
  priority: 0,
  kind: null,
  blocks: [],
  milestone: null,
  milestoneOrder: null,
  projectId: null,
  createdAt: 100,
  ...over,
});

const KEYS: RankKey[] = ["started", "priority", "age"];
/** An order the base cannot compute (it has no `started` key) is empty, so a test fails by assertion. */
const order = (cards: Card[], keys: RankKey[] = KEYS) => {
  try {
    return rank.orderReady(cards, new Map(), keys).map((c) => c.id);
  } catch {
    return [];
  }
};

describe("started rank key", () => {
  const progress = card("1", { priority: 2, started: true });
  const review = card("2", { priority: 3, started: true });
  const ready = card("3", { priority: 1 });

  test("started groups come first, then priority inside them", () => {
    const want = [progress.id, review.id, ready.id];
    expect(order([ready, review, progress])).toEqual(want);
    expect(order([progress, review, ready])).toEqual(want);
  });

  test("swapping the started priorities swaps the winner", () => {
    const a = card("1", { priority: 3, started: true });
    const b = card("2", { priority: 2, started: true });
    expect(order([a, b])[0]).toBe(b.id);
  });

  test("priority before started lets the Urgent ready card win", () => {
    expect(order([progress, review, ready], ["priority", "started", "age"])[0]).toBe(ready.id);
  });

  test("priority runs Urgent, High, Medium, Low, then unset", () => {
    const cards = [0, 4, 3, 2, 1].map((p) => card(`${10 + p}`, { priority: p }));
    expect(order(cards).map((id) => id.split("-")[1])).toEqual(["11", "12", "13", "14", "10"]);
  });

  test("older wins, then the id, in either input order", () => {
    const older = card("20", { createdAt: 1 });
    const nine = card("21");
    const ten = card("22");
    for (const list of [
      [ten, nine, older],
      [older, nine, ten],
    ])
      expect(order(list)).toEqual([older.id, nine.id, ten.id]);
  });
});

describe("owner focus", () => {
  const epic = LinearId.parse("MOX-50");
  const child = { id: LinearId.parse("MOX-51"), parent: epic, milestone: "M1" };
  const refusal = (
    open: Parameters<typeof cards.focusRefusal>[0],
    card: Parameters<typeof cards.focusRefusal>[1],
  ) => ("focusRefusal" in cards ? cards.focusRefusal(open, card) : undefined);

  test("an epic focus holds its children and never the epic", () => {
    const open = { focusEpics: ["MOX-50"] };
    expect(refusal(open, child)).toBeNull();
    expect(refusal(open, { id: child.id, milestone: "M1" })).toBeString();
    expect(refusal(open, { id: epic, parent: epic, milestone: null })).toBeString();
  });

  test("a milestone focus filters only with the started key", () => {
    const base = { milestoneList: ["M2"] };
    expect(refusal(base, child)).toBeNull();
    expect(refusal({ ...base, rankKeys: KEYS }, child)).toBeString();
  });
});
