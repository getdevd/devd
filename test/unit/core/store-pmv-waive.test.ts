import { describe, expect, test } from "bun:test";
import { draftRecords } from "../../../src/core/card-criteria.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { criterionHash, waivedReasons } from "../../../src/pmv/pmv.ts";
import { checkHolds } from "../../../src/tick/done.ts";

const COMMIT = "a".repeat(40);
const A1 = CardId.parse("A-1");

/** A store with card A-1 landed at COMMIT. */
function landed(): Store {
  const res = Store.open(":memory:", new FakeClock(7_000));
  if (!res.ok) throw new Error(res.error.kind);
  res.value.upsertCard({
    card_id: A1,
    repo: "r",
    card_class: null,
    spawn_time: 1,
    merge_time: 2,
    wall_time_ms: null,
    input_tokens: null,
    cache_read_tokens: null,
    cache_creation_tokens: null,
    output_tokens: null,
  });
  res.value.recordLanding(A1, COMMIT);
  return res.value;
}

const waiver = (over: Partial<Parameters<Store["claimPmvWaiver"]>[0]> = {}) => ({
  card: "A-1",
  criterion: 3,
  reason: "no staging exists for this repo",
  by: "owner",
  ...over,
});
const allow = () => null;

describe("claimPmvWaiver", () => {
  test("appends one pmv.waived event with the whole waiver and the landed commit", () => {
    const s = landed();
    expect(s.claimPmvWaiver(waiver(), allow)).toEqual({ kind: "claimed", commit: COMMIT });
    const [e, ...rest] = s.eventsOfKind("pmv.waived");
    expect(rest).toEqual([]);
    expect(e).toMatchObject({ at: 7_000, data: { ...waiver(), commit: COMMIT } });
    expect(s.cardEvents("A-1")).toHaveLength(1);
    s.close();
  });

  test("a refusal of the check is returned and appends nothing", () => {
    const s = landed();
    expect(s.claimPmvWaiver(waiver(), () => "not eligible")).toEqual({
      kind: "refused",
      why: "not eligible",
    });
    expect(s.eventsOfKind("pmv.waived")).toEqual([]);
    s.close();
  });

  test("the check runs once, after the duplicate check, before the append and inside the claim's transaction", () => {
    const s = landed();
    const seen: number[] = [];
    s.claimPmvWaiver(waiver(), () => {
      seen.push(s.eventsOfKind("pmv.waived").length);
      return null;
    });
    expect(seen).toEqual([0]);
    expect(s.eventsOfKind("pmv.waived")).toHaveLength(1);
    s.close();
  });

  test("a write made by the check is rolled back when the check throws", () => {
    const s = landed();
    expect(() =>
      s.claimPmvWaiver(waiver(), () => {
        s.appendEvent("probe.inside-check", { card: "A-1" });
        throw new Error("check failed");
      }),
    ).toThrow("check failed");
    expect(s.eventsOfKind("probe.inside-check")).toEqual([]);
    expect(s.eventsOfKind("pmv.waived")).toEqual([]);
    s.close();
  });

  test("a card with no landing is refused", () => {
    const s = landed();
    expect(s.claimPmvWaiver(waiver({ card: "B-2" }), allow)).toMatchObject({ kind: "refused" });
    expect(s.eventsOfKind("pmv.waived")).toEqual([]);
    s.close();
  });

  test("the same card, commit and criterion is refused and appends nothing", () => {
    const s = landed();
    expect(s.claimPmvWaiver(waiver(), allow).kind).toBe("claimed");
    expect(s.finishPmvWaiverCleanup("A-1", 3, COMMIT)).toBe(true);
    expect(s.finishPmvWaiverCleanup("A-1", 3, COMMIT)).toBe(false);
    expect(s.claimPmvWaiver(waiver({ reason: "another reason, long enough" }), allow)).toEqual({
      kind: "already",
      commit: COMMIT,
    });
    expect(s.claimPmvWaiver(waiver({ by: "tl1" }), allow).kind).toBe("already");
    expect(s.eventsOfKind("pmv.waived")).toHaveLength(1);
    s.close();
  });

  test("another criterion or another landed commit is a separate claim", () => {
    const s = landed();
    expect(s.claimPmvWaiver(waiver(), allow).kind).toBe("claimed");
    expect(s.claimPmvWaiver(waiver({ criterion: 4 }), allow).kind).toBe("claimed");
    s.recordLanding(A1, "b".repeat(40));
    expect(s.claimPmvWaiver(waiver(), allow)).toEqual({ kind: "claimed", commit: "b".repeat(40) });
    expect(s.eventsOfKind("pmv.waived")).toHaveLength(3);
    s.close();
  });
});

describe("a waiver is tied to the criterion text it accepted", () => {
  const card = (c8: string, c9 = "other") =>
    `## Acceptance criteria\n\nC1 | kind: pre-merge | assert: one\nC2 | kind: pre-merge | assert: ${c8}\n   pass: it works\nC3 | kind: pre-merge | assert: ${c9}\n`;
  const save = (s: Store, description: string) =>
    s.saveCardText({
      card_id: LinearId.parse("A-1"),
      connection: "c",
      title: "t",
      description,
      saved_at: 1,
    });
  const withWaiver = (hashed: boolean, stored: string | null) => {
    const s = landed();
    s.recordPmvVerdict(
      {
        card_id: A1,
        commit_sha: COMMIT,
        verdict: "FAIL",
        criteria: JSON.stringify([{ n: 2, verdict: "FAIL", evidence: "e" }]),
      },
      { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
    );
    if (stored !== null) save(s, stored);
    const hash = stored === null ? "f".repeat(64) : criterionHash(draftRecords(stored), 2);
    s.claimPmvWaiver(
      waiver({ criterion: 2, ...(hashed && hash !== null ? { criterion_hash: hash } : {}) }),
      allow,
    );
    return s;
  };

  test("rewriting the criterion's first line or a continuation line ends the waiver", () => {
    for (const edited of [
      card("changed"),
      card("old").replace("pass: it works", "pass: it works better"),
    ]) {
      const s = withWaiver(true, card("old"));
      expect(waivedReasons(s, "A-1", COMMIT).has(2)).toBe(true);
      expect(checkHolds(s, "A-1", COMMIT)).toBe(true);
      save(s, edited);
      expect(waivedReasons(s, "A-1", COMMIT).has(2)).toBe(false);
      expect(checkHolds(s, "A-1", COMMIT)).toBe(false);
      s.close();
    }
  });

  test("unchanged text, a change in another criterion, or no hash keeps the waiver", () => {
    const s = withWaiver(true, card("old"));
    save(s, card("old", "other changed"));
    expect(waivedReasons(s, "A-1", COMMIT).has(2)).toBe(true);
    s.close();
    const old = withWaiver(false, card("old"));
    save(old, card("rewritten"));
    expect(waivedReasons(old, "A-1", COMMIT).has(2)).toBe(true);
    old.close();
  });

  test("a waiver with a hash and no stored card text does not count", () => {
    const s = withWaiver(true, null);
    expect(waivedReasons(s, "A-1", COMMIT).has(2)).toBe(false);
    s.close();
  });
});

const USAGE = {
  input_tokens: 0,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  output_tokens: 0,
};

/** A landed card with a stored CANNOT_JUDGE verdict whose criteria 2 and 3 are not a PASS. */
function cannotJudge(): Store {
  const s = landed();
  s.appendEvent("card.landed", { card: "A-1", seq: 1, commit: COMMIT });
  s.recordPmvVerdict(
    {
      card_id: A1,
      commit_sha: COMMIT,
      verdict: "CANNOT_JUDGE",
      criteria: JSON.stringify([
        { n: 1, verdict: "PASS", evidence: "ok" },
        { n: 2, verdict: "FAIL", evidence: "bad" },
        { n: 3, verdict: "CANNOT_JUDGE", evidence: "no key" },
      ]),
    },
    USAGE,
  );
  return s;
}

describe("reopenVerification of a CANNOT_JUDGE landing with no notice", () => {
  test("records the reopen while a non-PASS criterion is unwaived", () => {
    const s = cannotJudge();
    s.appendEvent("pmv.waived", {
      card: "A-1",
      commit: COMMIT,
      criterion: 2,
      reason: "r",
      by: "o",
    });
    expect(s.reopenVerification("A-1", "again", "owner")).toBeNull();
    expect(s.eventsOfKind("verify.reopened")).toHaveLength(1);
    s.close();
  });

  test("records verify.reopened when every non-PASS criterion is waived", () => {
    const s = cannotJudge();
    for (const criterion of [2, 3])
      s.appendEvent("pmv.waived", { card: "A-1", commit: COMMIT, criterion, reason: "r", by: "o" });
    expect(s.reopenVerification("A-1", "again", "owner")).toBeNull();
    expect(s.eventsOfKind("verify.reopened")).toHaveLength(1);
    s.close();
  });

  test("refuses again once a waiver is unwaived", () => {
    const s = cannotJudge();
    for (const criterion of [2, 3])
      s.appendEvent("pmv.waived", { card: "A-1", commit: COMMIT, criterion, reason: "r", by: "o" });
    s.appendEvent("pmv.unwaived", {
      card: "A-1",
      commit: COMMIT,
      criterion: 3,
      reason: "back",
      by: "owner",
    });
    expect(s.undeliveredCannotJudge("A-1", COMMIT)).not.toBeNull();
    s.close();
  });
});

describe("unwaive", () => {
  test("a repeated waiver after an unwaive is not a duplicate", () => {
    const s = landed();
    expect(s.claimPmvWaiver(waiver(), allow).kind).toBe("claimed");
    s.appendEvent("pmv.unwaived", {
      card: "A-1",
      commit: COMMIT,
      criterion: 3,
      reason: "back",
      by: "owner",
    });
    expect(s.claimPmvWaiver(waiver(), allow).kind).toBe("claimed");
    s.finishPmvWaiverCleanup("A-1", 3, COMMIT);
    expect(s.claimPmvWaiver(waiver(), allow).kind).toBe("already");
    expect(
      s.waiveAfterNotice({ card: "A-1", commit: COMMIT, criterion: 3, reason: "r", by: "o" }),
    ).toContain("already waived");
    s.close();
  });
});
