import { describe, expect, test } from "bun:test";
import type { FindingReplyRow, ReviewVerdictRow } from "../../../src/core/store.ts";
import { priorFindings, scopeMatches } from "../../../src/gates/review/lineage.ts";

describe("scopeMatches", () => {
  test("a directory scope covers the files under it", () => {
    expect(scopeMatches("src/tick", "src/tick/audit.ts")).toBe(true);
    expect(scopeMatches("src/tick", "src/tick/x/y.ts")).toBe(true);
    expect(scopeMatches("src/tick/", "src/tick/audit.ts")).toBe(true);
    expect(scopeMatches("src/tick", "src/ticker/a.ts")).toBe(false);
    expect(scopeMatches("src/tick", "src/tick.ts")).toBe(false);
  });

  test("a file scope, a glob scope and any keep the glob rule", () => {
    expect(scopeMatches("src/tick/audit.ts", "src/tick/audit.ts")).toBe(true);
    expect(scopeMatches("src/tick/audit.ts", "src/tick/other.ts")).toBe(false);
    expect(scopeMatches("src/tick/*.ts", "src/tick/audit.ts")).toBe(true);
    expect(scopeMatches("src/tick/*.ts", "src/tick/x/y.ts")).toBe(false);
    expect(scopeMatches("src/tick/*.ts", "src/other/a.ts")).toBe(false);
    expect(scopeMatches("any", "src/other/a.ts")).toBe(true);
  });
});

describe("a decided-by reply with a directory scope", () => {
  test("is applied to a finding in a file under it", () => {
    const finding = {
      id: "F1",
      severity: "major",
      file: "src/tick/audit.ts",
      line: 1,
      problem: "p",
      fix: "f",
      criterion_ref: null,
      decided_ref: null,
      prior_ref: null,
      caused_by_fix: false,
      unrequested_edit: false,
      evidence: null,
      also: [],
    };
    const row: ReviewVerdictRow = {
      id: 1,
      card_id: "A-1",
      base_commit: "b",
      head_tree: "t",
      round: 1,
      verdict: "FAIL",
      at: 0,
      rebase_review: false,
      carried_from_tree: null,
      findings: JSON.stringify([finding]),
    };
    const reply: FindingReplyRow = {
      id: 1,
      card_id: "A-1",
      finding_id: "F1",
      kind: "decided-by",
      ref: "D1",
      reason: null,
      after_row: 1,
      at: 0,
    };
    const decided = [{ id: "D1", scope: "src/tick", topic: "t", reason: "r" }];
    expect(priorFindings([row], [], [reply], decided)[0]?.status).toBe("decided");
  });
});
