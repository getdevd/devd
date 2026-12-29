import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SHA = "a".repeat(40);
const STALE = 600_000;
const MIN = 60_000;
const hold = { card_id: "A-1", commit_sha: SHA, dependency: "A-2" };

function world() {
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  return { store: opened.value, clock };
}

describe("a pmv hold", () => {
  test("is written once and kept in the file", () => {
    const { store } = world();
    expect(store.holdPmv(hold)).toBe(true);
    expect(store.holdPmv(hold)).toBe(false);
    expect(store.listPmvHolds()).toEqual([
      { ...hold, card_id: CardId.parse("A-1"), held_at: 1_000, claimed_by: null, claimed_at: null },
    ]);
  });

  test("making a hold drops the verdict of the same commit", () => {
    const { store } = world();
    const usage = {
      input_tokens: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      output_tokens: 0,
    };
    store.recordPmvVerdict(
      { card_id: CardId.parse("A-1"), commit_sha: SHA, verdict: "PASS", criteria: "[]" },
      usage,
    );
    store.holdPmv(hold);
    expect(store.getPmvVerdict("A-1", SHA)).toBeNull();
  });

  test("two overlapping claims: one wins", () => {
    const { store } = world();
    store.holdPmv(hold);
    expect(store.claimPmvHold("A-1", SHA, "t1", STALE)).toBe(true);
    expect(store.claimPmvHold("A-1", SHA, "t2", STALE)).toBe(false);
    expect(store.getPmvHold("A-1")?.claimed_by).toBe("t1");
  });

  test("a rerun that renews every minute is not claimable after 20 minutes", () => {
    const { store, clock } = world();
    store.holdPmv(hold);
    store.claimPmvHold("A-1", SHA, "t1", STALE);
    for (let i = 0; i < 20; i++) {
      clock.advance(MIN);
      expect(store.renewPmvHold("A-1", SHA, "t1")).toBe(true);
      expect(store.claimPmvHold("A-1", SHA, "t2", STALE)).toBe(false);
    }
  });

  test("a claim not renewed for 10 minutes can be claimed again, and the old owner is out", () => {
    const { store, clock } = world();
    store.holdPmv(hold);
    store.claimPmvHold("A-1", SHA, "t1", STALE);
    clock.advance(STALE - 1);
    expect(store.claimPmvHold("A-1", SHA, "t2", STALE)).toBe(false);
    clock.advance(1);
    expect(store.claimPmvHold("A-1", SHA, "t2", STALE)).toBe(true);
    expect(store.renewPmvHold("A-1", SHA, "t1")).toBe(false);
    expect(store.clearPmvHold("A-1", SHA, "t1")).toBe(false);
    expect(store.getPmvHold("A-1")?.claimed_by).toBe("t2");
  });

  test("only the claim owner clears it; after that nothing can claim it", () => {
    const { store, clock } = world();
    store.holdPmv(hold);
    expect(store.clearPmvHold("A-1", SHA, "t1")).toBe(false);
    store.claimPmvHold("A-1", SHA, "t1", STALE);
    expect(store.clearPmvHold("A-1", SHA, "t2")).toBe(false);
    expect(store.clearPmvHold("A-1", SHA, "t1")).toBe(true);
    clock.advance(STALE * 3);
    expect(store.claimPmvHold("A-1", SHA, "t3", STALE)).toBe(false);
    expect(store.listPmvHolds()).toEqual([]);
  });
});
