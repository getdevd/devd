import { describe, expect, test } from "bun:test";
import type { DecidedEntry } from "../../../src/core/card-sections.ts";
import type {
  FindingReplyRow,
  FindingWaiverRow,
  ReviewBudget,
  ReviewVerdictRow,
} from "../../../src/core/store.ts";

/** The module, loaded inside a test so a base without it fails by assertion. */
async function load() {
  const mod = await import("../../../src/gates/review/report.ts").catch(() => null);
  expect(mod?.capReport).toBeDefined();
  if (mod === null) throw new Error("no report module");
  return mod;
}

const BUDGET: ReviewBudget = {
  rounds_used: 3,
  no_verdict_attempts: 0,
  cap_raised_at: null,
  cap_extra: 0,
  rebase_cap_extra: 0,
  rebase_rounds_used: 0,
  rebased_at: null,
};

const f = (id: string, over: object = {}) => ({
  id,
  severity: "major",
  file: "src/a.ts",
  line: 1,
  problem: `problem ${id}`,
  fix: "fix it",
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

/** Review `n` (from 1) has row id `n * 10`. */
const row = (n: number, findings: object[], over: object = {}): ReviewVerdictRow => ({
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
  ...over,
});

let replyId = 0;
const reply = (
  finding: string,
  kind: FindingReplyRow["kind"],
  afterRow: number,
  over: Partial<FindingReplyRow> = {},
): FindingReplyRow => ({
  id: ++replyId,
  card_id: "A-1",
  finding_id: finding,
  kind,
  ref: kind === "disputed" ? null : kind === "fixed" ? "abc1234" : "D1",
  reason: kind === "disputed" ? "the helper is also used by X" : null,
  after_row: afterRow,
  at: 1,
  ...over,
});

const waiver = (id: string): FindingWaiverRow => ({
  id: 1,
  card_id: "A-1",
  finding_id: id,
  reason: "tolerable",
  by: "tl",
  session_id: null,
  at: 9,
});

const D = (id: string, scope = "any"): DecidedEntry => ({ id, scope, topic: "t", reason: "r" });

const ids = (xs: { id: string }[]) => xs.map((x) => x.id);

/** Five reviews, as the card's second criterion describes. */
function fixture() {
  const inRows = (n: number) => {
    const out: object[] = [];
    if (n <= 5) out.push(f("F1", { severity: "blocker", criterion_ref: "C1" }));
    if (n <= 2) out.push(f("F6", { criterion_ref: "C1" }));
    if (n >= 2) {
      const evidence = { decided_ref: "D1", evidence: "fails on 0" };
      out.push(f("F2", n === 3 ? { ...evidence, disposition: "widened" } : evidence));
    }
    if (n >= 4) out.push(f("F3", { criterion_ref: "C2" }));
    if (n === 5) {
      out.push(f("F4", { disposition: "parked" }));
      out.push(f("F5", { severity: "blocker", disposition: "decided", decided_ref: "D1" }));
    }
    return out;
  };
  return [1, 2, 3, 4, 5].map((n) => row(n, inRows(n)));
}

describe("capReport budget and overrides", () => {
  test("the cap follows the stored budget state", async () => {
    const { capReport, reportText } = await load();
    const at = (b: Partial<ReviewBudget>) => capReport("A-1", [], [], [], [], { ...BUDGET, ...b });
    const fix = at({});
    expect([fix.budget_kind, fix.cap]).toEqual(["fix-round", 9]);
    expect(reportText(fix)).toBe(
      "A-1: 0 reviews, fix-round cap 9, 0 surviving blocking finding(s)",
    );
    for (const b of [
      { rebased_at: 5 },
      { rebase_rounds_used: 1 },
      { rebased_at: 5, rebase_rounds_used: 1 },
    ]) {
      const r = at(b);
      expect([r.budget_kind, r.cap]).toEqual(["rebase-review", 10]);
    }
    expect(reportText(at({ rebased_at: 5 }))).toBe(
      "A-1: 0 reviews, rebase-review cap 10, 0 surviving blocking finding(s)",
    );
    expect(at({ rebased_at: 5, rebase_cap_extra: 3 }).cap).toBe(13);
  });

  test("an override is a blocking instance with decided_ref and evidence, whatever came later", async () => {
    const { capReport } = await load();
    const o = { decided_ref: "D1", evidence: "case" };
    const rows = [
      row(1, [
        f("F1", { ...o, disposition: "widened" }),
        f("F2", { ...o, disposition: "waived" }),
        f("F3", { ...o, disposition: "decided" }),
        f("F4", o),
        f("F5", o),
        f("F6", o),
      ]),
      row(2, []),
    ];
    const r = capReport("A-1", rows, [reply("F5", "fixed", 5)], [waiver("F6")], [], BUDGET);
    expect(r.overrides.map((x) => x.finding)).toEqual(["F4", "F5", "F6"]);
    expect(r.overrides[0]).toEqual({
      finding: "F4",
      review: 1,
      decided_ref: "D1",
      evidence: "case",
    });
  });

  test("a decided-by reply whose entry is gone or out of scope leaves the finding surviving", async () => {
    const { capReport } = await load();
    const rows = [row(1, [f("F1")])];
    const r = (decided: DecidedEntry[]) =>
      capReport("A-1", rows, [reply("F1", "decided-by", 10, { ref: "D1" })], [], decided, BUDGET);
    expect(ids(r([D("D1")]).surviving)).toEqual([]);
    expect(ids(r([]).surviving)).toEqual(["F1"]);
    expect(ids(r([D("D1", "docs/**")]).surviving)).toEqual(["F1"]);
  });

  test("a disputed reply is carried with its reason and printed", async () => {
    const { capReport, reportText } = await load();
    const r = capReport("A-1", [row(1, [f("F1")])], [reply("F1", "disputed", 10)], [], [], BUDGET);
    expect(r.surviving[0]?.reply).toEqual({
      kind: "disputed",
      ref: null,
      reason: "the helper is also used by X",
    });
    expect(reportText(r)).toContain("reply disputed: the helper is also used by X");
  });
});

describe("capReport findings", () => {
  test("ranks the survivors and fills the lists", async () => {
    const { capReport } = await load();
    const d1 = D("D1");
    const r = capReport("A-1", fixture(), [reply("F3", "disputed", 50)], [], [d1], BUDGET);
    expect(r.reviews).toBe(5);
    expect(ids(r.surviving)).toEqual(["F1", "F3", "F2"]);
    expect(r.surviving.find((s) => s.id === "F2")?.flags).toEqual({
      decided_overridden: "D1",
      widened_held: 1,
      disputed: false,
      fix_rejected: 0,
      caused_by_fix: false,
    });
    expect(r.surviving.find((s) => s.id === "F3")?.flags.disputed).toBe(true);
    expect(r.surviving[0]).toMatchObject({ first_round: 1, last_round: 5, rounds_listed: 5 });
    expect(ids(r.parked)).toEqual(["F4"]);
    expect(r.decided).toEqual([{ id: "F5", decided_ref: "D1" }]);
  });

  test("a fresh decided-by reply puts a finding in decided before any review", async () => {
    const { capReport } = await load();
    const rows = [...fixture().slice(0, 4), row(5, [f("F7")])];
    const r = capReport(
      "A-1",
      rows,
      [reply("F7", "decided-by", 50, { ref: "D2" })],
      [],
      [D("D2")],
      BUDGET,
    );
    expect(r.decided).toEqual([{ id: "F7", decided_ref: "D2" }]);
    expect(ids(r.surviving)).not.toContain("F7");
  });

  test("fixed, withdrawn and rejected fixes", async () => {
    const { capReport } = await load();
    const rows = [
      row(1, [f("F1"), f("F2"), f("F3"), f("F4")]),
      row(2, [f("F1"), f("F2"), f("F4")]),
      row(3, [f("F1"), f("F4")]),
    ];
    const replies = [
      reply("F1", "fixed", 10),
      reply("F2", "disputed", 10),
      reply("F3", "disputed", 10),
      reply("F4", "fixed", 30),
    ];
    const r = capReport("A-1", rows, replies, [], [], BUDGET);
    // F1: fixed, then listed again twice: the fix was rejected; the reply is stale.
    expect(r.surviving.find((s) => s.id === "F1")?.flags.fix_rejected).toBe(2);
    // F2 was disputed and then omitted: withdrawn. F3 too. F4 is fixed and not listed again.
    expect(ids(r.surviving)).toEqual(["F1"]);
    const again = capReport(
      "A-1",
      [row(1, [f("F2")]), row(2, [f("F2")])],
      [reply("F2", "disputed", 10)],
      [],
      [],
      BUDGET,
    );
    expect(again.surviving[0]?.flags.fix_rejected).toBe(0);
  });

  test("a waiver wins over everything, replies change nothing, runs are equal", async () => {
    const { capReport } = await load();
    const rows = fixture();
    const w = [waiver("F1")];
    const r = capReport("A-1", rows, [reply("F1", "fixed", 50)], w, [], BUDGET);
    expect(ids(r.surviving)).not.toContain("F1");
    expect(r.waived).toEqual([{ id: "F1", reason: "tolerable", by: "tl", at: 9 }]);
    expect(r.decided.map((d) => d.id)).not.toContain("F1");
    const again = capReport("A-1", rows, [reply("F1", "fixed", 50)], w, [], BUDGET);
    expect(JSON.stringify(again)).toBe(JSON.stringify(r));
  });

  test("an id parked and then blocking survives; once waived it is only waived", async () => {
    const { capReport } = await load();
    const rows = [
      row(1, [f("F1", { disposition: "parked" })]),
      row(2, [f("F1", { criterion_ref: "C1" })]),
    ];
    const r = capReport("A-1", rows, [], [], [], BUDGET);
    expect(ids(r.surviving)).toEqual(["F1"]);
    expect(r.parked).toEqual([]);
    const w = capReport("A-1", rows, [], [waiver("F1")], [], BUDGET);
    expect([w.surviving, w.parked, w.decided]).toEqual([[], [], []]);
    expect(ids(w.waived)).toEqual(["F1"]);
  });

  test("a parked id that is waived is only waived", async () => {
    const { capReport } = await load();
    const w = capReport(
      "A-1",
      [row(1, [f("F1", { disposition: "parked" })])],
      [],
      [waiver("F1")],
      [],
      BUDGET,
    );
    expect(w.parked).toEqual([]);
  });

  test("legacy ids order by row and position, before F ids", async () => {
    const { capReport } = await load();
    // Listed out of order on purpose: the order comes from the ids, not from the row.
    const rows = [row(1, [f("F3"), f("FL7x2"), f("FL7x1")], { id: 7 })];
    expect(ids(capReport("A-1", rows, [], [], [], BUDGET).surviving)).toEqual([
      "FL7x1",
      "FL7x2",
      "F3",
    ]);
  });
});
