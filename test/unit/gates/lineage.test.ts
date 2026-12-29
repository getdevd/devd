import { describe, expect, test } from "bun:test";
import type { ReviewVerdictRow } from "../../../src/core/store.ts";
import { normalizeAnswer, priorFindings } from "../../../src/gates/review/lineage.ts";
import { Finding, parseVerdict } from "../../../src/gates/review/verdict.ts";

const NEW_FIELDS = {
  criterion_ref: null,
  decided_ref: null,
  prior_ref: null,
  caused_by_fix: false,
  unrequested_edit: false,
  evidence: null,
  also: [],
};
const finding = (over: object = {}) => ({
  severity: "major",
  file: "a.ts",
  line: 1,
  problem: "p",
  fix: "f",
  ...NEW_FIELDS,
  ...over,
});
const answer = (f: object) => JSON.stringify({ verdict: "FAIL", findings: [f] });

describe("parseVerdict with the structured finding", () => {
  test("accepts all twelve fields", () => {
    expect(
      parseVerdict(answer(finding({ evidence: "x", also: [{ file: "b.ts", line: 3 }] }))),
    ).toHaveProperty("verdict");
  });

  test.each([
    ["evidence", (f: Record<string, unknown>) => delete f.evidence],
    ["also", (f: Record<string, unknown>) => delete f.also],
    ["unrequested_edit", (f: Record<string, unknown>) => delete f.unrequested_edit],
    [
      "criterion_ref",
      (f: Record<string, unknown>) => {
        f.criterion_ref = "X1";
      },
    ],
    [
      "decided_ref",
      (f: Record<string, unknown>) => {
        f.decided_ref = "D0";
      },
    ],
    [
      "caused_by_fix",
      (f: Record<string, unknown>) => {
        f.caused_by_fix = "no";
      },
    ],
    [
      "id",
      (f: Record<string, unknown>) => {
        f.id = "F1";
      },
    ],
  ])("rejects a bad %s with a reason that names it", (field, mutate) => {
    const f: Record<string, unknown> = finding();
    mutate(f);
    const res = parseVerdict(answer(f));
    expect("invalid" in res && res.invalid).toContain(field);
  });

  test("takes an answer with no verdict, a PASS with a blocker and a FAIL with only minors", () => {
    const body = (extra: object, f: object) => JSON.stringify({ ...extra, findings: [f] });
    expect(parseVerdict(body({}, finding()))).toHaveProperty("verdict");
    expect(
      parseVerdict(body({ verdict: "PASS" }, finding({ severity: "blocker" }))),
    ).toHaveProperty("verdict");
    expect(parseVerdict(answer(finding({ severity: "minor" })))).toHaveProperty("verdict");
    expect(parseVerdict(JSON.stringify({ findings: [], extra: 1 }))).toHaveProperty("invalid");
  });
});

const ctx = {
  card: "A-1",
  criteria: ["C1"],
  decided: ["D1"],
  prior: [{ id: "F1" }, { id: "F2" }],
  round: 3,
};
const f = (over: object = {}) => Finding.parse(finding(over));

describe("normalizeAnswer", () => {
  test("a prior_ref keeps the id and new findings count up from the highest F", () => {
    const res = normalizeAnswer([f({ prior_ref: "F2" }), f(), f()], ctx);
    expect(res.findings.map((x) => x.id)).toEqual(["F2", "F3", "F4"]);
    expect(res.events).toEqual([]);
  });

  test("with no prior findings the ids are F1, F2", () => {
    const res = normalizeAnswer([f(), f()], { ...ctx, prior: [] });
    expect(res.findings.map((x) => x.id)).toEqual(["F1", "F2"]);
  });

  test("a ref that names nothing becomes null and is logged", () => {
    const res = normalizeAnswer(
      [f({ criterion_ref: "C9", decided_ref: "D5", prior_ref: "F9" })],
      ctx,
    );
    expect(res.findings[0]).toMatchObject({
      id: "F3",
      criterion_ref: null,
      decided_ref: null,
      prior_ref: null,
    });
    expect(res.events).toEqual([
      {
        kind: "review.ref-dropped",
        data: { card: "A-1", round: 3, field: "criterion_ref", value: "C9" },
      },
      {
        kind: "review.ref-dropped",
        data: { card: "A-1", round: 3, field: "decided_ref", value: "D5" },
      },
      {
        kind: "review.ref-dropped",
        data: { card: "A-1", round: 3, field: "prior_ref", value: "F9" },
      },
    ]);
  });

  test("known refs are kept", () => {
    const res = normalizeAnswer([f({ criterion_ref: "C1", decided_ref: "D1" })], ctx);
    expect(res.findings[0]).toMatchObject({ criterion_ref: "C1", decided_ref: "D1" });
  });

  test("a second finding that cites the same earlier finding keeps the ref and gets a new id", () => {
    const res = normalizeAnswer([f({ prior_ref: "F2" }), f({ prior_ref: "F2" }), f()], ctx);
    expect(res.findings.map((x) => [x.id, x.prior_ref])).toEqual([
      ["F2", "F2"],
      ["F3", "F2"],
      ["F4", null],
    ]);
    expect(res.events).toEqual([]);
  });
});

let next = 0;
function row(over: Partial<ReviewVerdictRow> & { findings: string }): ReviewVerdictRow {
  next += 1;
  return {
    id: next,
    card_id: "A-1",
    base_commit: "b",
    head_tree: "t",
    round: next,
    verdict: "FAIL",
    at: 0,
    rebase_review: false,
    carried_from_tree: null,
    ...over,
  };
}
const stored = (id: string, over: object = {}) => ({ ...finding(over), id });
const rowOf = (ids: string[], over: Partial<ReviewVerdictRow> = {}) =>
  row({
    findings: JSON.stringify(ids.map((id) => stored(id, { problem: `${id}@${next + 1}` }))),
    ...over,
  });

describe("priorFindings", () => {
  test("collapses by id with first_round, rounds, status and the latest text", () => {
    next = 0;
    const out = priorFindings([rowOf(["F1", "F2"]), rowOf(["F2", "F3"]), rowOf(["F3"])]);
    const byId = Object.fromEntries(out.map((x) => [x.id, x]));
    expect(byId.F3).toMatchObject({ status: "open", first_round: 2, rounds: [2, 3] });
    expect(byId.F1).toMatchObject({ status: "withdrawn", rounds: [1] });
    expect(byId.F2).toMatchObject({ status: "withdrawn", rounds: [1, 2], problem: "F2@2" });
  });

  test("review numbers ignore the round column and keep `also`", () => {
    next = 0;
    const also = [{ file: "b.ts", line: 5 }];
    const rows = [
      row({ round: 1, findings: JSON.stringify([stored("F1", { also })]) }),
      row({ round: 2, findings: JSON.stringify([stored("F2")]) }),
      row({ round: 1, rebase_review: true, findings: JSON.stringify([stored("F1", { also })]) }),
    ];
    const f1 = priorFindings(rows).find((x) => x.id === "F1");
    expect(f1).toMatchObject({ first_round: 1, rounds: [1, 3], status: "open", also });
  });

  test("a carried row is not read", () => {
    next = 0;
    const out = priorFindings([
      rowOf(["F1"]),
      row({ verdict: "PASS", findings: "[]", carried_from_tree: "t0" }),
    ]);
    expect(out[0]).toMatchObject({ id: "F1", status: "open" });
  });

  test("a legacy row gets stable ids and default fields", () => {
    next = 0;
    const old = { severity: "major", file: "a.ts", line: 1, problem: "p", fix: "f" };
    const legacy = row({ findings: JSON.stringify([old, old]) });
    const ids = (rows: ReviewVerdictRow[]) => priorFindings(rows).map((x) => x.id);
    expect(ids([legacy])).toEqual([`FL${legacy.id}x1`, `FL${legacy.id}x2`]);
    expect(ids([legacy, rowOf(["F1"])])).toContain(`FL${legacy.id}x2`);
    expect(priorFindings([legacy])[0]).toMatchObject({
      criterion_ref: null,
      caused_by_fix: false,
      unrequested_edit: false,
      evidence: null,
      also: [],
    });
  });
});

describe("priorFindings and dispositions", () => {
  const withDisposition = (id: string, disposition: string, over: object = {}) =>
    stored(id, { disposition, ...over });
  const rowWith = (...fs: object[]) => row({ findings: JSON.stringify(fs) });

  test("a widened instance never replaces the id's state and is counted", () => {
    next = 0;
    const out = priorFindings([
      rowWith(stored("F1", { problem: "first" })),
      rowWith(
        withDisposition("F1", "widened", { problem: "wide", also: [{ file: "b.ts", line: 2 }] }),
      ),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      problem: "first",
      status: "open",
      rounds: [1],
      widened_count: 1,
      first_places: [{ file: "a.ts", line: 1 }],
    });
  });

  test("the first instance's places survive a later instance that moved", () => {
    next = 0;
    const out = priorFindings([rowWith(stored("F1")), rowWith(stored("F1", { line: 9 }))]);
    expect(out[0]).toMatchObject({ line: 9, first_places: [{ file: "a.ts", line: 1 }] });
  });

  test("decided and parked dispositions give those statuses", () => {
    next = 0;
    const out = priorFindings([
      rowWith(withDisposition("F1", "decided"), withDisposition("F2", "parked")),
      rowWith(stored("F3")),
    ]);
    const status = Object.fromEntries(out.map((x) => [x.id, x.status]));
    expect(status).toEqual({ F1: "decided", F2: "parked", F3: "open" });
  });

  test("a row from before the disposition reads as blocking", () => {
    next = 0;
    expect(priorFindings([rowWith(stored("F1"))])[0]?.disposition).toBe("blocking");
  });
});

describe("priorFindings with waivers", () => {
  const waiver = (finding_id: string) => ({
    id: 1,
    card_id: "A-1",
    finding_id,
    reason: "ruled on",
    by: "tl",
    session_id: null,
    at: 7,
  });

  test("a waived id is waived over every other status, others carry a null waiver", () => {
    next = 0;
    const rows = [rowOf(["F1", "F2"]), rowOf(["F2"])];
    const out = priorFindings(rows, [waiver("F1"), waiver("F2")]);
    const byId = Object.fromEntries(out.map((x) => [x.id, x]));
    // F1 was omitted by the latest review; F2 is open in it.
    expect(byId.F1).toMatchObject({
      status: "waived",
      waiver: { reason: "ruled on", by: "tl", at: 7 },
    });
    expect(byId.F2?.status).toBe("waived");
    const none = priorFindings(rows, [waiver("F1")]);
    expect(none.find((x) => x.id === "F2")).toMatchObject({ status: "open", waiver: null });
  });

  test("a waived id stays waived over a decided disposition", () => {
    next = 0;
    const decided = row({ findings: JSON.stringify([stored("F1", { disposition: "decided" })]) });
    expect(priorFindings([decided], [waiver("F1")])[0]?.status).toBe("waived");
  });
});
