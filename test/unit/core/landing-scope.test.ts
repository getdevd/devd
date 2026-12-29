/**
 * A card that lands again starts with no state of its earlier landing: verdicts, waits, holds,
 * waivers, rerun history, the review budget, the rebase marker and the TL wake. A run of
 * `devd pmv` that began before a landing writes nothing after it.
 */

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import {
  type NewReviewVerdict,
  type NewSession,
  type SessionUsage,
  Store,
} from "../../../src/core/store.ts";
import { allowanceFor, raiseCapBy } from "../../../src/gates/review/gate.ts";
import { stoppedCards } from "../../../src/tick/tl-wake.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = CardId.parse("A-1");
const X = "1".repeat(40);
const R2A = "3".repeat(40);
const R2B = "4".repeat(40);
const TREE = "e".repeat(40);
const MAIN = "9".repeat(40);
const NOW = 1_000_000;

function open(path: string, clock = new FakeClock(NOW)): Store {
  const res = Store.open(path, clock);
  if (!res.ok) throw new Error(res.error.kind);
  return res.value;
}
const fresh = (clock = new FakeClock(NOW)) =>
  open(join(tempDir("landing-scope-"), "devd.db"), clock);

const finish = (s: Store, commit = X) =>
  s.finishLanding({
    card_id: CARD,
    commit,
    repo: "/r/a",
    merge_time: 100,
    card_class: "1-3",
    connection: "one",
  });

function repoRow(s: Store, key: string, commit: string) {
  s.recordRepoLanding({
    card_id: CARD,
    repo_key: key,
    repo: `/r/${key}`,
    commit_sha: commit,
    base_commit: MAIN,
    head_tree: TREE,
    changed_files: 1,
    merged_at: 100,
  });
}

/** A two-repo card, landed once; the second landing is a change of repo 2 only. */
function landedOnce(clock?: FakeClock): Store {
  const s = fresh(clock);
  repoRow(s, "r1", X);
  repoRow(s, "r2", R2A);
  finish(s);
  return s;
}
function landAgain(s: Store): boolean {
  repoRow(s, "r2", R2B);
  return finish(s);
}

const USAGE: SessionUsage = {
  input_tokens: 1,
  cache_read_tokens: 1,
  cache_creation_tokens: 1,
  output_tokens: 1,
};
const verdictRow = (verdict: "PASS" | "FAIL", commit = X) => ({
  card_id: CARD,
  commit_sha: commit,
  verdict,
  criteria: "[]",
});

describe("reset at a new landing", () => {
  test("verdicts, waits and holds of the card go; a repeat ship keeps new ones", () => {
    const s = landedOnce();
    const Z = "5".repeat(40);
    s.recordPmvVerdict(verdictRow("PASS"), USAGE);
    s.recordPmvVerdict(
      {
        ...verdictRow("FAIL", Z),
        waits: [{ criterion: 1, kind: "release", version: "0.9.1" }],
      },
      USAGE,
    );
    s.holdPmv({ card_id: CARD, commit_sha: X.replace(/1/g, "6"), dependency: "A-2" });
    expect(s.getPmvVerdict(CARD, X)).not.toBeNull();
    expect(s.getPmvHold(CARD)).not.toBeNull();
    expect(s.pmvWaitMarks().filter((m) => m.card_id === CARD).length).toBe(2);

    expect(landAgain(s)).toBe(true);
    expect(s.getPmvVerdict(CARD, X)).toBeNull();
    expect(s.getPmvVerdict(CARD, Z)).toBeNull();
    expect(s.getPmvHold(CARD)).toBeNull();
    expect(s.pmvWaitMarks().filter((m) => m.card_id === CARD)).toEqual([]);

    s.recordPmvVerdict(verdictRow("PASS"), USAGE);
    s.recordPmvVerdict(
      { ...verdictRow("FAIL", Z), waits: [{ criterion: 1, kind: "release", version: "0.9.1" }] },
      USAGE,
    );
    s.holdPmv({ card_id: CARD, commit_sha: X.replace(/1/g, "6"), dependency: "A-2" });
    expect(landAgain(s)).toBe(false);
    expect(finish(s)).toBe(false);
    expect(s.getPmvVerdict(CARD, X)).not.toBeNull();
    expect(s.getPmvHold(CARD)).not.toBeNull();
    expect(s.pmvWaitMarks().filter((m) => m.card_id === CARD).length).toBe(2);
  });

  test("the first landing resets nothing", () => {
    const s = fresh();
    s.recordPmvVerdict(verdictRow("PASS"), USAGE);
    s.recordReviewVerdict(review(1));
    finish(s);
    expect(s.getPmvVerdict(CARD, X)).not.toBeNull();
    expect(s.reviewBudget(CARD).rounds_used).toBe(1);
  });
});

const review = (round: number, over: Partial<NewReviewVerdict> = {}): NewReviewVerdict => ({
  card_id: CARD,
  base_commit: MAIN,
  head_tree: TREE,
  round,
  verdict: "FAIL",
  findings: "[]",
  ...over,
});

describe("review budget", () => {
  test("a landing clears rounds, the rebase marker and the no-verdict count", async () => {
    const s = landedOnce();
    for (const r of [1, 2, 3]) s.recordReviewVerdict(review(r));
    s.markRebased("A-1");
    for (let i = 0; i < 3; i++) s.recordNoVerdictAttempt("A-1");
    expect(s.reviewBudget("A-1")).toMatchObject({
      rounds_used: 3,
      no_verdict_attempts: 3,
    });
    expect(s.reviewBudget("A-1").rebased_at).not.toBeNull();
    const before = await allowanceFor(s, "A-1", "7".repeat(40));
    expect(before.refusal).not.toBeNull();

    landAgain(s);
    expect(s.reviewBudget("A-1")).toMatchObject({
      rounds_used: 0,
      rebase_rounds_used: 0,
      rebased_at: null,
      no_verdict_attempts: 0,
    });
    const after = await allowanceFor(s, "A-1", "8".repeat(40));
    expect(after).toMatchObject({ refusal: null, budget: "normal", used: 0 });
  });

  test("a raised cap stays after a landing", () => {
    const s = landedOnce();
    s.addReviewCap("A-1", "fix");
    const cap = s.reviewBudget("A-1").cap_extra;
    expect(cap).toBeGreaterThan(0);
    landAgain(s);
    expect(s.reviewBudget("A-1").cap_extra).toBe(cap);
  });

  test("a card with one landing reports what it did before", () => {
    const s = landedOnce();
    for (const r of [1, 2]) s.recordReviewVerdict(review(r));
    s.markRebased("A-1");
    expect(finish(s)).toBe(false);
    expect(s.reviewBudget("A-1")).toMatchObject({ rounds_used: 2 });
    expect(s.reviewBudget("A-1").rebased_at).not.toBeNull();
  });

  test("raise-cap: a card with a review after its newest landing is raised, else refused", () => {
    const s = landedOnce();
    // No review at all: refused.
    expect(raiseCapBy(s, "A-1").landed).toBe(X);
    for (let r = 1; r <= 5; r++) s.recordReviewVerdict(review(r));
    landAgain(s);
    // No review since the second landing: refused.
    expect(raiseCapBy(s, "A-1").landed).toBe(X);
    for (let r = 1; r <= 5; r++) s.recordReviewVerdict(review(r));
    const raised = raiseCapBy(s, "A-1");
    expect(raised.landed).toBeUndefined();
    expect(raised.applied).toBeGreaterThan(0);
    expect(s.eventsOfKind("review.cap-raised")).toHaveLength(1);
  });
});

describe("TL wake", () => {
  function engineer(s: Store, id: string, startedAt: number, exitAfter: number, clock: FakeClock) {
    const row: NewSession = {
      session_id: id,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "w1",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "running",
      started_at: startedAt,
    };
    s.insertSession(row);
    clock.advance(exitAfter);
    s.recordSessionExit(id, "stop");
  }

  test("a session between two landings is settled; one after the second is a reopen", () => {
    const clock = new FakeClock(NOW);
    const s = fresh(clock);
    s.upsertCard({
      card_id: CARD,
      repo: "r",
      card_class: null,
      spawn_time: 1,
      merge_time: null,
      wall_time_ms: null,
      input_tokens: null,
      output_tokens: null,
      cache_read_tokens: null,
      cache_creation_tokens: null,
    });
    repoRow(s, "r1", X);
    repoRow(s, "r2", R2A);
    clock.advance(1_000);
    s.finishLanding({
      card_id: CARD,
      commit: X,
      repo: "/r/a",
      merge_time: clock.now(),
      card_class: "1-3",
      connection: "one",
    });
    clock.advance(1_000);
    engineer(s, "s1", clock.now(), 1_000, clock);
    clock.advance(1_000);
    landAgain(s);
    expect(stoppedCards({ store: s }, ["A-1"])).toEqual([]);
    clock.advance(1_000);
    engineer(s, "s2", clock.now(), 1_000, clock);
    expect(stoppedCards({ store: s }, ["A-1"]).map((c) => c.card)).toEqual(["A-1"]);
  });
});
