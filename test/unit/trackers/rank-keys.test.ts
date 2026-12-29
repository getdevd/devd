import { describe, expect, test } from "bun:test";
import type { RankKey } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import * as rank from "../../../src/trackers/rank.ts";
import type { TrackerBlocked } from "../../../src/trackers/tracker.ts";

type Card = Parameters<typeof rank.compareCards>[0];

const blocks = (n: number, started = false): TrackerBlocked[] =>
  Array.from({ length: n }, (_, i) => ({ id: LinearId.parse(`MOX-9${i}`), open: true, started }));

function card(id: string, over: Partial<Card> = {}): Card {
  return {
    id: LinearId.parse(`MOX-${id}`),
    priority: 0,
    kind: null,
    blocks: [],
    milestone: "M3",
    milestoneOrder: 3,
    projectId: "p1",
    createdAt: 100,
    ...over,
  };
}
const M4 = { milestone: "M4", milestoneOrder: 4 };
const M5 = { milestone: "M5", milestoneOrder: 5 };
const current = new Map([["p1", "M3"]]);
/** The id of the card that ranks first under `keys`, whatever the argument order. */
const first = (a: Card, b: Card, keys: readonly RankKey[], cur = current) =>
  (rank.compareCards(a, b, cur, keys) < 0 ? a : b).id;

describe("rank keys", () => {
  test("the default list is blocker first, then the order of before", () => {
    expect(rank.DEFAULT_RANK_KEYS).toEqual([
      "blocker",
      "urgent",
      "milestone",
      "bug",
      "priority",
      "unblocks",
      "age",
    ]);
  });

  test("bug before milestone puts an M4 bug above an M3 feature; the default does not", () => {
    const bug = card("2", { ...M4, kind: "bug" });
    const feature = card("1", { kind: "feature" });
    expect(first(bug, feature, ["bug", "milestone", "priority"])).toBe(bug.id);
    expect(first(bug, feature, rank.DEFAULT_RANK_KEYS)).toBe(feature.id);
    expect(rank.compareCards(bug, feature, current)).toBeGreaterThan(0);
  });

  // The winner has the higher id, so only the tested key can put it first. The rival key
  // favours the loser: with the rival listed first, the loser wins.
  const cases: [RankKey, RankKey, Card, Card][] = [
    ["urgent", "bug", card("2", { priority: 1 }), card("1", { kind: "bug" })],
    ["bug", "priority", card("2", { kind: "bug", priority: 3 }), card("1", { priority: 2 })],
    ["milestone", "priority", card("2", { priority: 3 }), card("1", { ...M4, priority: 2 })],
    ["priority", "age", card("2", { priority: 1 }), card("1", { priority: 2, createdAt: 1 })],
    ["unblocks", "age", card("2", { blocks: blocks(2) }), card("1", { createdAt: 1 })],
    ["age", "unblocks", card("2", { createdAt: 50 }), card("1", { blocks: blocks(1) })],
  ];
  for (const [key, rival, winner, loser] of cases) {
    test(`${key} decides when listed first`, () => {
      expect(first(winner, loser, [key, rival])).toBe(winner.id);
      expect(first(winner, loser, [rival, key])).toBe(loser.id);
    });
  }

  test("milestone: current first, then the others in their order", () => {
    // The current milestone has a higher order than the others, so only "current first" puts it first.
    const m5Current = new Map([["p1", "M5"]]);
    const cards = [card("1", M4), card("2"), card("3", M5)];
    const sorted = [...cards].sort((a, b) => rank.compareCards(a, b, m5Current, ["milestone"]));
    expect(sorted.map((c) => c.id)).toEqual([
      LinearId.parse("MOX-3"),
      LinearId.parse("MOX-2"),
      LinearId.parse("MOX-1"),
    ]);
  });

  test("milestone: a card with no milestone sorts last", () => {
    const none = card("1", { milestone: null, milestoneOrder: null });
    expect(first(none, card("2", M5), ["milestone"])).toBe(LinearId.parse("MOX-2"));
    expect(first(none, card("2", M5), ["milestone"], new Map())).toBe(LinearId.parse("MOX-2"));
  });

  test("milestone: with no current milestone the milestone order decides", () => {
    const none = new Map<string, string>();
    expect(first(card("2", M4), card("1", M5), ["milestone"], none)).toBe(LinearId.parse("MOX-2"));
    expect(first(card("2"), card("1", M4), ["milestone"], none)).toBe(LinearId.parse("MOX-2"));
  });

  test("an omitted key does not decide; the id does", () => {
    const a = card("2", { priority: 1 });
    const b = card("1", { priority: 3 });
    expect(first(a, b, ["bug"])).toBe(b.id);
    expect(first(a, b, [])).toBe(b.id);
  });

  test("the id is last for every accepted list", () => {
    const all: RankKey[] = ["urgent", "bug", "milestone", "priority", "unblocks", "age"];
    // Every non-empty ordered subset of the keys.
    const lists: RankKey[][] = [];
    const grow = (list: RankKey[]) => {
      if (list.length > 0) lists.push(list);
      for (const k of all) if (!list.includes(k)) grow([...list, k]);
    };
    grow([]);
    expect(lists.length).toBe(1956);
    // Each pair differs in that one key only, and the winner has the higher id.
    const only = new Map<RankKey, { winner: Card; loser: Card }>([
      [
        "urgent",
        {
          winner: card("2", { kind: "bug", blocks: blocks(1, true) }),
          loser: card("1", { kind: "bug", blocks: blocks(1) }),
        },
      ],
      ["bug", { winner: card("2", { kind: "bug" }), loser: card("1", { kind: "feature" }) }],
      ["milestone", { winner: card("2"), loser: card("1", M4) }],
      ["priority", { winner: card("2", { priority: 2 }), loser: card("1", { priority: 3 }) }],
      [
        "unblocks",
        { winner: card("2", { blocks: blocks(2) }), loser: card("1", { blocks: blocks(1) }) },
      ],
      ["age", { winner: card("2", { createdAt: 50 }), loser: card("1", { createdAt: 90 }) }],
    ]);
    for (const keys of lists) {
      // Tied on every field: the id decides, in either argument order.
      expect(first(card("2"), card("1"), keys)).toBe(LinearId.parse("MOX-1"));
      expect(first(card("1"), card("2"), keys)).toBe(LinearId.parse("MOX-1"));
      // At each position the earlier keys tie and that key opposes the id: the key beats the id.
      for (const key of keys) {
        const pair = only.get(key);
        if (pair === undefined) throw new Error("no fixture");
        expect(first(pair.winner, pair.loser, keys)).toBe(pair.winner.id);
      }
    }
  });
});
