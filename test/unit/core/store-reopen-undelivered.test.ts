import { describe, expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";

const COMMIT = "b".repeat(40);
const A1 = CardId.parse("A-1");
const USAGE = {
  input_tokens: 0,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  output_tokens: 0,
};

/** A landed card with a CANNOT_JUDGE verdict and no stored notice. */
function undelivered(): Store {
  const res = Store.open(":memory:", new FakeClock(7_000));
  if (!res.ok) throw new Error(res.error.kind);
  const s = res.value;
  s.upsertCard({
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
  s.recordLanding(A1, COMMIT);
  s.recordPmvVerdict(
    {
      card_id: A1,
      commit_sha: COMMIT,
      verdict: "CANNOT_JUDGE",
      criteria: JSON.stringify([
        { n: 1, verdict: "PASS", evidence: "ok" },
        { n: 2, verdict: "FAIL", evidence: "bad" },
      ]),
    },
    USAGE,
  );
  return s;
}

const waive = (s: Store) =>
  s.waiveAfterNotice({ card: "A-1", commit: COMMIT, criterion: 2, reason: "r", by: "owner" });

describe("reopenVerification with no stored notice", () => {
  test("records the reopen and returns no refusal", () => {
    const s = undelivered();
    expect(s.undeliveredCannotJudge("A-1", COMMIT)).not.toBeNull();
    expect(s.reopenVerification("A-1", "handle the report", "owner")).toBeNull();
    expect(s.eventsOfKind("verify.reopened")).toHaveLength(1);
    s.close();
  });

  test("after the reopen no report is undelivered and a waive is accepted", () => {
    const s = undelivered();
    s.reopenVerification("A-1", "handle the report", "owner");
    expect(s.undeliveredCannotJudge("A-1", COMMIT)).toBeNull();
    expect(waive(s)).toBeNull();
    s.close();
  });

  test("before any reopen a waive is refused with the notice text", () => {
    const s = undelivered();
    expect(waive(s)).toContain("has not reached the team lead");
    expect(s.eventsOfKind("pmv.waived")).toEqual([]);
    s.close();
  });
});
