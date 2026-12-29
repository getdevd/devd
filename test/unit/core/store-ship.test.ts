import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import {
  LATEST_SCHEMA_VERSION,
  MIGRATIONS,
  type NewReviewVerdict,
  Store,
} from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = CardId.parse("A-1");
const BASE = "1".repeat(40);
const TREE = "2".repeat(40);
const COMMIT = "3".repeat(40);

function open(path: string, clock = new FakeClock(5_000)): Store {
  const res = Store.open(path, clock);
  if (!res.ok) throw new Error(res.error.kind);
  return res.value;
}

const row = (over: Partial<Parameters<Store["upsertCard"]>[0]> = {}) => ({
  card_id: CARD,
  repo: "example-handle2/one",
  card_class: null,
  spawn_time: 1_000,
  merge_time: null,
  wall_time_ms: null,
  input_tokens: 7,
  cache_read_tokens: 8,
  cache_creation_tokens: 9,
  output_tokens: 10,
  ...over,
});

describe("migration 7", () => {
  test("a version 6 database with verdicts and budgets moves to 7 and keeps every row", () => {
    const path = join(tempDir(), "devd.db");
    const db = new Database(path, { create: true, strict: true });
    db.run("PRAGMA synchronous = OFF");
    for (const m of MIGRATIONS.filter((m) => m.version <= 6)) db.run(m.sql);
    db.run("PRAGMA user_version = 6");
    db.run(
      `INSERT INTO review_verdicts (card_id, base_commit, head_tree, round, verdict, findings, at)
       VALUES ('A-1', '${BASE}', '${TREE}', 1, 'PASS', '[]', 1)`,
    );
    db.run(
      "INSERT INTO review_budgets (card_id, no_verdict_attempts, cap_raised_at) VALUES ('A-1', 2, 3)",
    );
    db.close();
    const store = open(path);
    expect(store.schemaVersion()).toBe(LATEST_SCHEMA_VERSION);
    expect(store.reviewPassed("A-1", BASE, TREE)).toBe(true);
    expect(store.reviewBudget("A-1")).toEqual({
      rounds_used: 1,
      no_verdict_attempts: 2,
      cap_raised_at: 3,
      cap_extra: 0,
      rebase_cap_extra: 0,
      rebase_rounds_used: 0,
      rebased_at: null,
    });
    store.close();
  });
});

describe("rebase-review budget in the store", () => {
  test("a rebase is marked once; rebase verdicts count apart from the normal rounds", () => {
    const store = open(join(tempDir(), "devd.db"));
    const verdict: Omit<NewReviewVerdict, "round"> = {
      card_id: "A-1",
      base_commit: BASE,
      head_tree: TREE,
      verdict: "FAIL",
      findings: "[]",
    };
    store.recordReviewVerdict({ ...verdict, round: 1 });
    store.recordNoVerdictAttempt("A-1");
    store.raiseReviewCap("A-1");
    store.markRebased("A-1");
    store.markRebased("A-1");
    store.recordReviewVerdict({ ...verdict, round: 1, rebase_review: true });
    expect(store.reviewBudget("A-1")).toEqual({
      rounds_used: 1,
      no_verdict_attempts: 1,
      cap_raised_at: 5_000,
      cap_extra: 0,
      rebase_cap_extra: 0,
      rebase_rounds_used: 1,
      rebased_at: 5_000,
    });
    expect(store.latestReviewVerdictForCard("A-1")).toMatchObject({ rebase_review: true });
    store.close();
  });
});

describe("the merged card row", () => {
  test("recordMerge writes merge time, wall time and class once and keeps the tokens", () => {
    const store = open(join(tempDir(), "devd.db"));
    store.upsertCard(row());
    expect(
      store.recordMerge({ card_id: CARD, repo: "x", merge_time: 61_000, card_class: "4-10" }),
    ).toBe(true);
    const merged = row({ card_class: "4-10", merge_time: 61_000, wall_time_ms: 60_000 });
    expect(store.getCard(CARD)).toEqual(merged);
    expect(
      store.recordMerge({ card_id: CARD, repo: "x", merge_time: 99_000, card_class: "11+" }),
    ).toBe(false);
    expect(store.getCard(CARD)).toEqual(merged);
    store.close();
  });

  test("a card with no row gets one with a null spawn time and a null wall time", () => {
    const store = open(join(tempDir(), "devd.db"));
    store.recordMerge({
      card_id: CARD,
      repo: "example-handle2/one",
      merge_time: 61_000,
      card_class: "1-3",
    });
    expect(store.getCard(CARD)).toEqual(
      row({
        spawn_time: null,
        merge_time: 61_000,
        card_class: "1-3",
        input_tokens: null,
        cache_read_tokens: null,
        cache_creation_tokens: null,
        output_tokens: null,
      }),
    );
    expect(store.getCard(CardId.parse("A-2"))).toBeNull();
    store.close();
  });

  test("a direct landing commit is recorded per card and replaced by a later one", () => {
    const store = open(join(tempDir(), "devd.db"));
    expect(store.landingCommit(CARD)).toBeNull();
    store.recordLanding(CARD, BASE);
    store.recordLanding(CARD, COMMIT);
    expect(store.landingCommit(CARD)).toBe(COMMIT);
    store.close();
  });
});

describe("migration 14 and carried reviews", () => {
  test("a version 13 database keeps its rows with carried_from_tree null", () => {
    const path = join(tempDir(), "devd.db");
    const db = new Database(path, { create: true, strict: true });
    db.run("PRAGMA synchronous = OFF");
    for (const m of MIGRATIONS.filter((m) => m.version <= 13)) db.run(m.sql);
    db.run("PRAGMA user_version = 13");
    db.run(
      `INSERT INTO review_verdicts (card_id, base_commit, head_tree, round, verdict, findings, at)
       VALUES ('A-1', '${BASE}', '${TREE}', 1, 'PASS', '[]', 1)`,
    );
    db.close();
    const store = open(path);
    expect(store.schemaVersion()).toBe(LATEST_SCHEMA_VERSION);
    expect(store.latestReviewVerdict("A-1", BASE, TREE)).toMatchObject({
      round: 1,
      verdict: "PASS",
      carried_from_tree: null,
    });
    store.close();
  });

  test("carryReview adds a PASS row only after a latest PASS, and it is no round", () => {
    const store = open(join(tempDir(), "devd.db"));
    const from = { base: BASE, tree: TREE };
    const to = { base: "4".repeat(40), tree: "5".repeat(40) };
    expect(store.carryReview("A-1", from, to)).toBe(false);
    const v = { card_id: "A-1", base_commit: BASE, head_tree: TREE, findings: "[]" };
    store.recordReviewVerdict({ ...v, round: 1, verdict: "PASS" });
    store.recordReviewVerdict({ ...v, round: 2, verdict: "FAIL" });
    expect(store.carryReview("A-1", from, to)).toBe(false);
    store.recordReviewVerdict({ ...v, round: 1, verdict: "FAIL", rebase_review: true });
    store.recordReviewVerdict({ ...v, round: 3, verdict: "PASS" });
    expect(store.reviewBudget("A-1")).toMatchObject({ rounds_used: 3, rebase_rounds_used: 1 });
    expect(store.carryReview("A-1", from, to)).toBe(true);
    expect(store.reviewPassed("A-1", to.base, to.tree)).toBe(true);
    expect(store.latestReviewVerdict("A-1", to.base, to.tree)?.carried_from_tree).toBe(TREE);
    expect(store.reviewBudget("A-1")).toMatchObject({ rounds_used: 3, rebase_rounds_used: 1 });
    store.close();
  });
});
