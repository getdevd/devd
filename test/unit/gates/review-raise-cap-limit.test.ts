import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { raiseCap, raiseCapBy } from "../../../src/gates/review/gate.ts";
import { tempDir } from "../../helpers/tmp.ts";

function open(path = join(tempDir(), "d.db")): Store {
  const res = Store.open(path, new FakeClock(5_000));
  if (!res.ok) throw new Error(res.error.kind);
  return res.value;
}

/** The cap each of `n` raises returned. A base that returns a number reads as undefined. */
const caps = (s: Store, n: number) =>
  Array.from({ length: n }, () => {
    const r: unknown = raiseCapBy(s, "A-1");
    return typeof r === "object" && r !== null && "cap" in r ? r.cap : r;
  });

/** The card's whole budget row, read apart from any Store. */
function rawRow(path: string): unknown {
  const db = new Database(path, { readonly: true });
  try {
    return db.query("SELECT * FROM review_budgets WHERE card_id = 'A-1'").get();
  } finally {
    db.close();
  }
}

const raised = (s: Store) =>
  s
    .cardEvents("A-1")
    .filter((e) => e.kind === "review.cap-raised")
    .map((e) => e.data);

describe("the raise-cap hard limit", () => {
  test("the fix cap climbs 12 to 30, then the call is refused with no change and no event", () => {
    const path = join(tempDir(), "d.db");
    const s = open(path);
    expect(caps(s, 7)).toEqual([12, 15, 18, 21, 24, 27, 30]);
    const before = s.reviewBudget("A-1");
    const rowBefore = rawRow(path);
    expect(raiseCapBy(s, "A-1")).toEqual({ budget: "fix", applied: 0, cap: 30 });
    expect(s.reviewBudget("A-1")).toEqual(before);
    expect(rawRow(path)).toEqual(rowBefore);
    expect(raised(s)).toHaveLength(7);
    expect(raised(s).every((d) => d.budget === "fix")).toBe(true);
    s.close();
  });

  test("with the poll's round first the fix cap goes 13 to 28, then 30", () => {
    const s = open();
    raiseCap(s, "A-1", "poll");
    expect(caps(s, 6)).toEqual([13, 16, 19, 22, 25, 28]);
    expect(raiseCapBy(s, "A-1")).toEqual({ budget: "fix", applied: 2, cap: 30 });
    expect(raiseCapBy(s, "A-1").applied).toBe(0);
    s.close();
  });

  test("a rebased card raises the rebase cap and leaves the fix cap alone", () => {
    const s = open();
    s.markRebased("A-1");
    expect(caps(s, 7)).toEqual([13, 16, 19, 22, 25, 28, 30]);
    expect(raiseCapBy(s, "A-1")).toEqual({ budget: "rebase", applied: 0, cap: 30 });
    expect(s.reviewBudget("A-1")).toMatchObject({ cap_extra: 0, rebase_cap_extra: 20 });
    expect(raised(s).every((d) => d.budget === "rebase")).toBe(true);
    s.close();
  });

  test("a card with rebase rounds used but no rebased_at raises the rebase cap", () => {
    const s = open();
    s.recordReviewVerdict({
      card_id: "A-1",
      base_commit: "b",
      head_tree: "t",
      round: 1,
      verdict: "FAIL",
      findings: "[]",
      rebase_review: true,
    });
    expect(s.reviewBudget("A-1")).toMatchObject({ rebase_rounds_used: 1, rebased_at: null });
    expect(raiseCapBy(s, "A-1")).toEqual({ budget: "rebase", applied: 3, cap: 13 });
    expect(s.reviewBudget("A-1").cap_extra).toBe(0);
    s.close();
  });
});
