import { describe, expect, test } from "bun:test";
import { LinearId } from "../../../src/core/ids.ts";
import { compareCards, orderReady } from "../../../src/trackers/rank.ts";
import type { TrackerBlocked } from "../../../src/trackers/tracker.ts";

type Card = Parameters<typeof compareCards>[0];

const open = (n: number, started = false): TrackerBlocked[] =>
  Array.from({ length: n }, (_, i) => ({ id: LinearId.parse(`MOX-9${i}`), open: true, started }));
const closed = (started: boolean): TrackerBlocked[] => [
  { id: LinearId.parse("MOX-90"), open: false, started },
];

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
const current = new Map([["p1", "M3"]]);
const ids = (cards: Card[]) => cards.map((c) => c.id.replace("MOX-", ""));

describe("orderReady", () => {
  test("applies the keys in order", () => {
    const cards = [
      card("1", { milestone: null, milestoneOrder: null, priority: 2 }), // Z
      card("2", { ...M4, priority: 2 }), // L
      card("3", { createdAt: 200 }), // N3
      card("4", { createdAt: 100 }), // N2
      card("5", { blocks: open(2), createdAt: 300 }), // N1
      card("6", { kind: "feature", priority: 2 }), // H
      card("7", { kind: "bug" }), // B
      card("8", { ...M4, priority: 1 }), // U
      card("9", { kind: "bug", blocks: open(1, true) }), // X
    ];
    expect(ids(orderReady(cards, current))).toEqual(["9", "8", "7", "6", "5", "4", "3", "2", "1"]);
    expect(ids(orderReady(cards.slice(0, 2), current))).toEqual(["2", "1"]);
  });

  test("key 1 is false for a non-bug, a blocked card not started, or a done blocked card", () => {
    const broken = card("1", { kind: "bug", blocks: open(1, true), createdAt: 500 });
    const others = [
      card("2", { kind: "feature", blocks: open(1, true) }),
      card("3", { kind: "bug", blocks: open(1, false) }),
      card("4", { kind: "bug", blocks: closed(true) }),
    ];
    for (const o of others) expect(compareCards(broken, o, current)).toBeLessThan(0);
  });

  test("priority sorts 1 to 4, then none", () => {
    const cards = [0, 4, 3, 2].map((p) => card(`1${p}`, { priority: p }));
    expect(orderReady(cards, current).map((c) => c.priority)).toEqual([2, 3, 4, 0]);
  });

  test("two projects each use their own current milestone", () => {
    const both = new Map([
      ["p1", "M3"],
      ["p2", "M7"],
    ]);
    const p1m4 = card("1", { ...M4 });
    const p1m3 = card("2");
    const p2m7 = card("3", { projectId: "p2", milestone: "M7", milestoneOrder: 7, createdAt: 900 });
    const p2m8 = card("4", {
      projectId: "p2",
      milestone: "M8",
      milestoneOrder: 8,
      kind: "bug",
      priority: 2,
      createdAt: 100,
    });
    const out = ids(orderReady([p1m4, p2m8, p2m7, p1m3], both));
    expect(out).toHaveLength(4);
    expect(out.indexOf("2")).toBeLessThan(out.indexOf("1"));
    expect(out.indexOf("3")).toBeLessThan(out.indexOf("4"));
  });

  test("with no card in the current milestone, the lower later milestone wins", () => {
    const p = card("1", {
      milestone: "M5",
      milestoneOrder: 5,
      kind: "bug",
      priority: 2,
      blocks: open(1),
      createdAt: 100,
    });
    const q = card("2", { ...M4, kind: "feature", createdAt: 900 });
    expect(ids(orderReady([p, q], current))).toEqual(["2", "1"]);
  });
});

describe("compareCards", () => {
  test("a closed blocked card counts less than an open one", () => {
    const fewer = card("1", { blocks: closed(false) });
    const more = card("2", { blocks: open(1) });
    expect(compareCards(fewer, more, current)).toBeGreaterThan(0);
  });

  test("a card with no kind ties with a feature on key 3", () => {
    const a = card("1", { kind: null });
    expect(compareCards(a, { ...a, kind: "feature" }, current)).toBe(0);
  });
});
