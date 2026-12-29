import { describe, expect, test } from "bun:test";
import { PmvVerdictRow } from "../../../src/core/store.ts";
import { holdingRefusal } from "../../../src/flow/acceptance.ts";
import { checkReport } from "../../../src/pmv/report.ts";

const entry = (n: number, verdict: string, evidence: string) => ({
  n,
  verdict,
  evidence,
  ...(verdict === "PASS" ? { command: "cmd", output: "out" } : {}),
  ...(verdict === "CANNOT_JUDGE" ? { cause: { kind: "deploy", resource: "staging" } } : {}),
});

describe("checkReport: CANNOT_JUDGE", () => {
  test("accepts a PASS and a CANNOT_JUDGE and gives the overall verdict CANNOT_JUDGE", () => {
    const r = checkReport(
      { criteria: [entry(1, "PASS", "ok"), entry(2, "CANNOT_JUDGE", "not deployed yet")] },
      [1, 2],
    );
    expect(r.ok && r.value.verdict).toBe("CANNOT_JUDGE");
  });

  test("refuses a CANNOT_JUDGE entry with blank evidence", () => {
    expect(checkReport({ criteria: [entry(1, "CANNOT_JUDGE", "  ")] }, [1]).ok).toBe(false);
  });

  test("a FAIL outranks a CANNOT_JUDGE, and PASS stays PASS", () => {
    const mixed = checkReport(
      { criteria: [entry(1, "FAIL", "bad"), entry(2, "CANNOT_JUDGE", "why")] },
      [1, 2],
    );
    expect(mixed.ok && mixed.value.verdict).toBe("FAIL");
    const pass = checkReport({ criteria: [entry(1, "PASS", "ok")] }, [1]);
    expect(pass.ok && pass.value.verdict).toBe("PASS");
  });

  test("an unwaived CANNOT_JUDGE criterion blocks the card, and a waiver clears it", () => {
    const parsed = PmvVerdictRow.safeParse({
      card_id: "A-1",
      commit_sha: "a".repeat(40),
      verdict: "CANNOT_JUDGE",
      criteria: JSON.stringify([entry(2, "CANNOT_JUDGE", "why")]),
      at: 1,
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const row = parsed.data;
    expect(holdingRefusal(new Map(), "A-1", row.commit_sha, row)).not.toBeNull();
    expect(holdingRefusal(new Map([[2, "w"]]), "A-1", row.commit_sha, row)).toBeNull();
  });
});
