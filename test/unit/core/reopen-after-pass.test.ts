import { describe, expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";

const C1 = "a".repeat(40);
const C2 = "b".repeat(40);
const A1 = CardId.parse("A-1");
const USAGE = { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 };

function landed(): Store {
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
  s.recordLanding(A1, C1);
  return s;
}

function report(s: Store, verdict: "PASS" | "FAIL" | "CANNOT_JUDGE", commit = C1): void {
  s.recordPmvVerdict(
    { card_id: A1, commit_sha: commit, verdict, criteria: JSON.stringify([{ n: 1, verdict }]) },
    USAGE,
  );
}

const reopens = (s: Store) => s.eventsOfKind("verify.reopened").length;

describe("reopenVerification after a PASS", () => {
  test("a passed commit with no waiver is refused and writes nothing", () => {
    const s = landed();
    report(s, "PASS");
    const text = s.reopenVerification("A-1", "again", "tl");
    expect(text).not.toBeNull();
    expect(text ?? "").toContain("A-1");
    expect(text ?? "").toContain(C1.slice(0, 12));
    expect(text ?? "").toContain("1970-01-01T00:00:07");
    expect(reopens(s)).toBe(0);
    s.close();
  });

  const NOT_PASS: ("FAIL" | "CANNOT_JUDGE")[] = ["FAIL", "CANNOT_JUDGE"];
  for (const verdict of NOT_PASS) {
    test(`a ${verdict} verdict is reopened`, () => {
      const s = landed();
      report(s, verdict);
      expect(s.reopenVerification("A-1", "again", "tl")).toBeNull();
      expect(reopens(s)).toBe(1);
      s.close();
    });
  }

  test("a PASS with a waiver in force is reopened", () => {
    const s = landed();
    report(s, "PASS");
    s.appendEvent("pmv.waived", { card: "A-1", commit: C1, criterion: 1, reason: "r", by: "tl" });
    expect(s.reopenVerification("A-1", "again", "tl")).toBeNull();
    expect(reopens(s)).toBe(1);
    s.close();
  });

  test("a card with no verdict is reopened", () => {
    const s = landed();
    expect(s.reopenVerification("A-1", "again", "tl")).toBeNull();
    expect(reopens(s)).toBe(1);
    s.close();
  });

  test("a new landing after the PASS is reopened", () => {
    const s = landed();
    report(s, "PASS");
    s.recordLanding(A1, C2);
    expect(s.reopenVerification("A-1", "again", "tl")).toBeNull();
    expect(reopens(s)).toBe(1);
    s.close();
  });

  test("a reopen newer than the PASS is not refused again", () => {
    const s = landed();
    report(s, "PASS");
    s.appendEvent("verify.reopened", { card: "A-1", reason: "x", by: "tl" });
    s.appendEvent("verify.started", { card: "A-1", commit: C1, round: 1, session: "v-1" });
    expect(s.reopenVerification("A-1", "again", "tl")).toBeNull();
    expect(reopens(s)).toBe(2);
    s.close();
  });
});
