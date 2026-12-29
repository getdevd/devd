import { describe, expect, test } from "bun:test";
import type { DecidedEntry } from "../../../../src/core/card-sections.ts";
import type {
  FindingReplyRow,
  ReviewBudget,
  ReviewVerdictRow,
} from "../../../../src/core/store.ts";
import {
  type PriorFinding,
  priorFindings,
  type StoredFinding,
} from "../../../../src/gates/review/lineage.ts";
import { capReport } from "../../../../src/gates/review/report.ts";
import { settle } from "../../../../src/gates/review/settle.ts";

const D1: DecidedEntry = { id: "D1", scope: "any", topic: "t", reason: "r" };
const BUDGET: ReviewBudget = {
  rounds_used: 3,
  no_verdict_attempts: 0,
  cap_raised_at: null,
  cap_extra: 0,
  rebase_cap_extra: 0,
  rebased_at: null,
  rebase_rounds_used: 0,
};
const finding = (id: string, over: Partial<StoredFinding> = {}): StoredFinding => ({
  id,
  severity: "major",
  file: "src/a.ts",
  line: 1,
  problem: `problem ${id}`,
  fix: "fix",
  criterion_ref: null,
  decided_ref: null,
  prior_ref: null,
  caused_by_fix: false,
  unrequested_edit: false,
  evidence: null,
  also: [],
  disposition: "blocking",
  ...over,
});
const row = (n: number, findings: StoredFinding[]): ReviewVerdictRow => ({
  id: n * 10,
  card_id: "A-1",
  base_commit: "b".repeat(40),
  head_tree: "c".repeat(40),
  round: n,
  verdict: "FAIL",
  findings: JSON.stringify(findings),
  at: n,
  rebase_review: false,
  carried_from_tree: null,
});
const decidedBy = (id: string, afterRow: number): FindingReplyRow => ({
  id: afterRow,
  card_id: "A-1",
  finding_id: id,
  kind: "decided-by",
  ref: "D1",
  reason: null,
  after_row: afterRow,
  at: 1,
});

/** What the review stores for a round: the finding after settle, given the earlier findings. */
function stored(round: number, prior: PriorFinding[], evidence: string | null = null) {
  const input = finding("F1", { prior_ref: prior.length > 0 ? "F1" : null, evidence });
  const s = settle({
    card: "A-1",
    round,
    findings: [input],
    decided: [D1],
    criteria: [{ id: "C1", text: "one" }],
    prior,
    changedPaths: [],
  });
  return s.findings;
}

const PROV: { kind: FindingReplyRow["kind"]; ref: string; reason: null } = {
  kind: "decided-by",
  ref: "D1",
  reason: null,
};

describe("a decided-by reply carries into later rounds", () => {
  test("the finding stays decided in rounds 2 and 3 with the same provenance", () => {
    const reply = decidedBy("F1", 10);
    const rows = [row(1, [finding("F1")])];
    rows.push(row(2, stored(2, priorFindings(rows, [], [reply], [D1]))));
    const r2 = priorFindings(rows, [], [reply], [D1]);
    expect(r2.map((p) => [p.id, p.status, p.reply])).toEqual([["F1", "decided", PROV]]);
    expect(capReport("A-1", rows, [reply], [], [D1], BUDGET).surviving).toEqual([]);
    rows.push(row(3, stored(3, r2)));
    const r3 = priorFindings(rows, [], [reply], [D1]);
    expect(r3.map((p) => [p.id, p.status, p.reply])).toEqual([["F1", "decided", PROV]]);
    expect(capReport("A-1", rows, [reply], [], [D1], BUDGET).surviving).toEqual([]);
  });

  test("a plain blocking instance after the reply is still decided", () => {
    const reply = decidedBy("F1", 10);
    const rows = [row(1, [finding("F1")]), row(2, [finding("F1")]), row(3, [finding("F1")])];
    const p = priorFindings(rows, [], [reply], [D1]);
    expect(p.map((x) => [x.status, x.reply])).toEqual([["decided", PROV]]);
  });

  test("evidence the reply already covered stays settled; changed evidence reopens", () => {
    const reply = decidedBy("F1", 10);
    const rows = [row(1, [finding("F1", { evidence: "it breaks X" })])];
    rows.push(row(2, stored(2, priorFindings(rows, [], [reply], [D1]), "it breaks X")));
    const same = capReport("A-1", rows, [reply], [], [D1], BUDGET);
    expect(same.surviving).toEqual([]);
    expect(priorFindings(rows, [], [reply], [D1])[0]?.status).toBe("decided");
    rows.push(row(3, stored(3, priorFindings(rows, [], [reply], [D1]), "it breaks Y")));
    const changed = capReport("A-1", rows, [reply], [], [D1], BUDGET);
    expect(changed.surviving.map((x) => x.id)).toEqual(["F1"]);
    expect(changed.surviving[0]?.flags.decided_overridden).toBe("D1");
  });

  test("new evidence on a plain blocking instance overrides the carried reply", () => {
    const reply = decidedBy("F1", 10);
    const rows = [row(1, [finding("F1")]), row(2, [finding("F1")])];
    rows.push(row(3, stored(3, priorFindings(rows, [], [reply], [D1]), "it breaks X")));
    const rep = capReport("A-1", rows, [reply], [], [D1], BUDGET);
    expect(rep.surviving.map((x) => x.id)).toEqual(["F1"]);
    expect(rep.surviving[0]?.flags.decided_overridden).toBe("D1");
  });

  test("an overridden finding that a later review omits is withdrawn", () => {
    const reply = decidedBy("F1", 10);
    const rows = [row(1, [finding("F1")]), row(2, [finding("F1", { evidence: "it breaks X" })])];
    rows.push(row(3, [finding("F2")]));
    const p = priorFindings(rows, [], [reply], [D1]);
    expect(p.find((x) => x.id === "F1")?.status).toBe("withdrawn");
  });

  test("an unreplied finding stays open and a new finding has no reply", () => {
    const rows = [row(1, [finding("F1")])];
    rows.push(row(2, stored(2, priorFindings(rows, [], [], [D1]))));
    rows.push(row(3, [finding("F1"), finding("F2")]));
    const p = priorFindings(rows, [], [], [D1]);
    expect(p.map((f) => [f.id, f.status, f.reply])).toEqual([
      ["F1", "open", null],
      ["F2", "open", null],
    ]);
    const other = priorFindings(rows, [], [decidedBy("F1", 10)], [D1]);
    expect(other.find((f) => f.id === "F2")?.reply).toBeNull();
  });
});

describe("a finding that cites the decided entry again", () => {
  test("covered evidence stays decided; changed evidence blocks", () => {
    const reply = decidedBy("F1", 10);
    const rows = [row(1, [finding("F1", { evidence: "it breaks X" })])];
    const prior = priorFindings(rows, [], [reply], [D1]);
    const run = (evidence: string) =>
      settle({
        card: "A-1",
        round: 2,
        findings: [finding("F1", { prior_ref: "F1", decided_ref: "D1", evidence })],
        decided: [D1],
        criteria: [{ id: "C1", text: "one" }],
        prior,
        changedPaths: [],
      }).findings[0]?.disposition;
    expect(run("it breaks X")).toBe("decided");
    expect(run("it breaks Y")).toBe("blocking");
    const other = settle({
      card: "A-1",
      round: 2,
      findings: [finding("F1", { prior_ref: "F1", decided_ref: "D2", evidence: "it breaks X" })],
      decided: [D1, { ...D1, id: "D2" }],
      criteria: [{ id: "C1", text: "one" }],
      prior,
      changedPaths: [],
    });
    expect(other.findings[0]?.disposition).toBe("blocking");
    const stored2 = [row(1, [finding("F1", { evidence: "it breaks X" })]), row(2, other.findings)];
    expect(priorFindings(stored2, [], [reply], [D1, { ...D1, id: "D2" }])[0]?.status).toBe("open");
  });
});

describe("a decided-by reply under a comma list scope", () => {
  const LIST: DecidedEntry = { ...D1, scope: "src/a/**,src/b/**" };
  const reply = decidedBy("F1", 10);
  const status = (file: string) =>
    priorFindings([row(1, [finding("F1", { file })])], [], [reply], [LIST]).map((p) => p.status);

  test("it applies to a file under one part and not to a file under none", () => {
    expect(status("src/b/x.ts")).toEqual(["decided"]);
    expect(status("src/c/x.ts")).toEqual(["open"]);
  });
});
