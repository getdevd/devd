import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { DecidedEntry } from "../../../src/core/card-sections.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { localSink } from "../../../src/core/events.ts";
import type { ReviewVerdictRow } from "../../../src/core/store.ts";
import { Store } from "../../../src/core/store.ts";
import {
  normalizeAnswer,
  type PriorFinding,
  priorFindings,
  type StoredFinding,
} from "../../../src/gates/review/lineage.ts";
import { scopeMatches, settle } from "../../../src/gates/review/settle.ts";
import { tempDir } from "../../helpers/tmp.ts";

const D1: DecidedEntry = { id: "D1", scope: "src/x/**", topic: "t", reason: "r" };
const C1 = [{ id: "C1", text: "one" }];

const f = (over: Partial<StoredFinding> = {}): StoredFinding => ({
  id: "F1",
  severity: "blocker",
  file: "src/x/a.ts",
  line: 10,
  problem: "p",
  fix: "f",
  criterion_ref: "C1",
  decided_ref: null,
  prior_ref: null,
  caused_by_fix: false,
  unrequested_edit: false,
  evidence: null,
  also: [],
  disposition: "blocking",
  ...over,
});

const prior = (over: Partial<PriorFinding> = {}): PriorFinding => ({
  ...f(),
  status: "open",
  first_round: 1,
  rounds: [1],
  row_id: 1,
  first_places: [{ file: "src/x/a.ts", line: 10 }],
  widened_count: 0,
  waiver: null,
  reply: null,
  ...over,
});

type Over = Partial<Parameters<typeof settle>[0]>;
const run = (findings: StoredFinding[], over: Over = {}) =>
  settle({
    card: "A-1",
    round: 1,
    findings,
    decided: [D1],
    criteria: C1,
    prior: [],
    changedPaths: [],
    ...over,
  });
const kinds = (r: ReturnType<typeof run>) => r.events.map((e) => e.kind);
const dispositions = (r: ReturnType<typeof run>) => r.findings.map((x) => x.disposition);

describe("scopeMatches", () => {
  test("any matches every file, a glob matches by path", () => {
    expect(scopeMatches("any", "z/q.ts")).toBe(true);
    expect(scopeMatches("src/x/**", "src/x/a/b.ts")).toBe(true);
    expect(scopeMatches("src/x/**", "src/y/b.ts")).toBe(false);
  });
});

describe("decided", () => {
  test("no evidence is decided; evidence keeps it blocking and logs an override", () => {
    const plain = run([f({ decided_ref: "D1" })]);
    expect(dispositions(plain)).toEqual(["decided"]);
    expect(plain.events).toEqual([
      {
        kind: "review.finding-decided",
        data: { card: "A-1", round: 1, finding: "F1", decided_ref: "D1", overridden: false },
      },
    ]);
    const over = run([f({ decided_ref: "D1", evidence: "a.ts:12 throws when the list is empty" })]);
    expect(dispositions(over)).toEqual(["blocking"]);
    expect(over.events[0]?.data).toMatchObject({ overridden: true });
  });

  test("a finding outside the scope loses its ref; scope any covers it", () => {
    const out = run([f({ decided_ref: "D1", file: "src/y/b.ts" })]);
    expect(out.findings[0]).toMatchObject({ decided_ref: null, disposition: "blocking" });
    expect(kinds(out)).toEqual(["review.decided-ref-ignored"]);
    const any = run([f({ decided_ref: "D1", file: "src/y/b.ts" })], {
      decided: [{ ...D1, scope: "any" }],
    });
    expect(dispositions(any)).toEqual(["decided"]);
  });
});

describe("decided with a comma list scope", () => {
  const list = { decided: [{ ...D1, scope: "src/a/**,src/b/**" }] };

  test("a finding under one part is covered, a finding under none stays blocking", () => {
    expect(dispositions(run([f({ decided_ref: "D1", file: "src/b/x.ts" })], list))).toEqual([
      "decided",
    ]);
    const out = run([f({ decided_ref: "D1", file: "src/c/x.ts" })], list);
    expect(out.findings[0]).toMatchObject({ decided_ref: null, disposition: "blocking" });
  });

  test("evidence keeps a covered finding blocking", () => {
    const out = run(
      [f({ decided_ref: "D1", file: "src/b/x.ts", evidence: "x.ts:3 throws" })],
      list,
    );
    expect(dispositions(out)).toEqual(["blocking"]);
  });
});

describe("grown places", () => {
  const one = prior({ first_places: [{ file: "a.ts", line: 10 }] });
  const grown = (over: Partial<StoredFinding> = {}) =>
    f({
      prior_ref: "F1",
      file: "a.ts",
      line: 10,
      severity: "major",
      evidence: "a.ts:40 breaks the first criterion",
      also: [
        { file: "b.ts", line: 5 },
        { file: "a.ts", line: 40 },
      ],
      ...over,
    });

  test("a major finding with extra places stays blocking and the verdict is FAIL", () => {
    const out = run([grown()], { prior: [one], round: 2 });
    expect(dispositions(out)).toEqual(["blocking"]);
    expect(kinds(out)).not.toContain("review.finding-widened");
    expect(out.verdict).toBe("FAIL");
  });

  test("a waived id with extra places stays waived", () => {
    const out = run([grown({ criterion_ref: null })], {
      prior: [{ ...one, status: "waived" }],
      round: 2,
    });
    expect(dispositions(out)).toEqual(["waived"]);
    expect(out.verdict).toBe("PASS");
  });

  test("a grown finding that cites a decided entry still follows it", () => {
    const out = run([grown({ decided_ref: "D1", evidence: null, file: "src/x/a.ts" })], {
      prior: [one],
      round: 2,
    });
    expect(dispositions(out)).toEqual(["decided"]);
  });
});

describe("stored history", () => {
  const stored = (over: object) => ({ ...f(), id: "F1", ...over });
  const rowFor = (id: number, findings: object[]): ReviewVerdictRow => ({
    id,
    card_id: "A-1",
    base_commit: "b",
    head_tree: "t",
    round: id,
    verdict: "FAIL",
    at: 0,
    rebase_review: false,
    carried_from_tree: null,
    findings: JSON.stringify(findings),
  });

  test("a stored widened row parses, and first_places is recorded", () => {
    const out = priorFindings([
      rowFor(1, [stored({ file: "a.ts", line: 1 })]),
      rowFor(2, [stored({ disposition: "widened", also: [{ file: "b.ts", line: 2 }] })]),
    ]);
    expect(out[0]).toMatchObject({
      widened_count: 1,
      first_places: [{ file: "a.ts", line: 1 }],
    });
    const fresh = priorFindings([rowFor(3, [stored({ file: "c.ts", line: 7, also: [] })])]);
    expect(fresh[0]?.first_places).toEqual([{ file: "c.ts", line: 7 }]);
  });

  test("a historical review.finding-widened event is stored and read back", () => {
    const res = Store.open(join(tempDir(), "devd.db"), new FakeClock(1_000));
    if (!res.ok) throw new Error(res.error.kind);
    const store = res.value;
    const data = {
      card: "A-1",
      round: 2,
      finding: "F1",
      from_places: [{ file: "a.ts", line: 10 }],
      to_places: [{ file: "b.ts", line: 5 }],
    };
    localSink(store).append("review.finding-widened", data);
    const rows = store.eventsOfKind("review.finding-widened");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.data).toEqual(data);
  });
});

describe("park and claims", () => {
  const loose = (over: Partial<StoredFinding> = {}) =>
    f({ severity: "major", criterion_ref: null, ...over });

  test("a new major with no criterion is parked; with one it blocks", () => {
    const out = run([loose()]);
    expect(dispositions(out)).toEqual(["parked"]);
    expect(kinds(out)).toEqual(["review.finding-parked"]);
    expect(dispositions(run([loose({ criterion_ref: "C1" })]))).toEqual(["blocking"]);
  });

  test("a minor is never parked and never fails the verdict", () => {
    const out = run([loose({ severity: "minor" })]);
    expect(dispositions(out)).toEqual(["blocking"]);
    expect(out.verdict).toBe("PASS");
  });

  test("caused_by_fix counts in round 2 for a file in the diff only", () => {
    const claim = loose({ caused_by_fix: true });
    const ok = run([claim], { round: 2, changedPaths: ["src/x/a.ts"] });
    expect(dispositions(ok)).toEqual(["blocking"]);
    expect(ok.events).toEqual([]);
    for (const over of [{ round: 1, changedPaths: ["src/x/a.ts"] }, { round: 2 }]) {
      const out = run([claim], over);
      expect(dispositions(out)).toEqual(["parked"]);
      expect(out.events[0]).toEqual({
        kind: "review.claim-ignored",
        data: { card: "A-1", round: over.round, finding: "F1", claim: "caused_by_fix" },
      });
    }
  });

  test("unrequested_edit counts for a file in the diff only", () => {
    const claim = loose({ unrequested_edit: true });
    const ok = run([claim], { changedPaths: ["src/x/a.ts"] });
    expect(dispositions(ok)).toEqual(["blocking"]);
    expect(ok.verdict).toBe("FAIL");
    const out = run([claim]);
    expect(dispositions(out)).toEqual(["parked"]);
    expect(out.events[0]?.data).toMatchObject({ claim: "unrequested_edit" });
  });

  test("a card with no criteria parks nothing and logs no-criteria once", () => {
    const out = run([loose(), loose({ id: "F2" })], { criteria: [] });
    expect(dispositions(out)).toEqual(["blocking", "blocking"]);
    expect(kinds(out)).toEqual(["review.no-criteria"]);
    expect(kinds(run([], { criteria: [] }))).toEqual(["review.no-criteria"]);
    expect(kinds(run([f({ severity: "minor" })], { criteria: [] }))).toEqual([
      "review.no-criteria",
    ]);
  });
});

describe("inherit", () => {
  const again = (over: Partial<StoredFinding> = {}) =>
    f({ prior_ref: "F1", criterion_ref: "C1", ...over });
  const run2 = (findings: StoredFinding[], p: PriorFinding, over: Over = {}) =>
    run(findings, { prior: [p], round: 2, ...over });

  test("a parked id stays parked; evidence makes it blocking", () => {
    const p = prior({ disposition: "parked", status: "parked" });
    expect(dispositions(run2([again()], p))).toEqual(["parked"]);
    expect(dispositions(run2([again({ evidence: "x" })], p))).toEqual(["blocking"]);
  });

  test("a decided id keeps its ref and logs the use, with the override flag", () => {
    const p = prior({ disposition: "decided", decided_ref: "D1", status: "decided" });
    const plain = run2([again()], p);
    expect(plain.findings[0]).toMatchObject({ disposition: "decided", decided_ref: "D1" });
    expect(plain.events[0]).toMatchObject({
      kind: "review.finding-decided",
      data: { overridden: false },
    });
    const over = run2([again({ evidence: "x" })], p);
    expect(over.findings[0]).toMatchObject({ disposition: "blocking", decided_ref: "D1" });
    expect(over.events[0]?.data).toMatchObject({ overridden: true });
  });

  test("an entry that is gone or no longer matches is not inherited", () => {
    const p = prior({ disposition: "decided", decided_ref: "D1", status: "decided" });
    for (const over of [{ decided: [] }, { decided: [{ ...D1, scope: "src/z/**" }] }]) {
      const out = run2([again()], p, over);
      expect(dispositions(out)).toEqual(["blocking"]);
      expect(out.findings[0]?.decided_ref).toBeNull();
      expect(kinds(out)).toEqual(["review.decided-ref-ignored"]);
    }
  });

  test("a ref cleared by the scope check is not restored from the prior", () => {
    const p = prior({
      disposition: "decided",
      decided_ref: "D1",
      status: "decided",
      first_places: [{ file: "src/y/b.ts", line: 10 }],
    });
    const out = run2([again({ decided_ref: "D1", file: "src/y/b.ts" })], p);
    expect(dispositions(out)).toEqual(["blocking"]);
    expect(out.findings[0]?.decided_ref).toBeNull();
    expect(kinds(out)).toEqual(["review.decided-ref-ignored"]);
  });
});

describe("verdict", () => {
  test("it is computed from the blocking findings, whatever the model said", () => {
    expect(run([f()], { modelVerdict: "PASS" }).verdict).toBe("FAIL");
    const held = run([f({ decided_ref: "D1" }), f({ id: "F2", criterion_ref: null })], {
      modelVerdict: "FAIL",
    });
    expect(held.verdict).toBe("PASS");
    expect(held.events.at(-1)).toEqual({
      kind: "review.verdict-differs",
      data: { card: "A-1", round: 1, model: "FAIL", computed: "PASS" },
    });
    const mixed = run([f({ severity: "minor" }), f({ id: "F2" })], { modelVerdict: "FAIL" });
    expect(mixed.verdict).toBe("FAIL");
    expect(kinds(mixed)).not.toContain("review.verdict-differs");
    expect(run([]).verdict).toBe("PASS");
  });
});

describe("a waived id", () => {
  const waivedPrior = (over: Partial<PriorFinding> = {}) =>
    prior({
      status: "waived",
      waiver: { reason: "ruled on", by: "tl", at: 1 },
      ...over,
    });
  const again = (over: Partial<StoredFinding> = {}) =>
    f({ prior_ref: "F1", criterion_ref: null, ...over });
  const go = (findings: StoredFinding[]) => run(findings, { prior: [waivedPrior()], round: 2 });

  test("a waived id listed again with the same shape is waived", () => {
    const out = go([again()]);
    expect(dispositions(out)).toEqual(["waived"]);
    expect(out.verdict).toBe("PASS");
  });

  test("a wider span is still waived", () => {
    const out = go([again({ also: [{ file: "src/x/a.ts", line: 40 }] })]);
    expect(dispositions(out)).toEqual(["waived"]);
    expect(kinds(out)).not.toContain("review.finding-widened");
  });

  test("a finding with no prior_ref at the same place gets a new id and blocks", () => {
    const { prior_ref, id, ...rest } = f();
    const waivedOne = waivedPrior();
    const n = normalizeAnswer([{ ...rest, prior_ref: null }], {
      card: "A-1",
      criteria: ["C1"],
      decided: [],
      prior: [waivedOne],
      round: 2,
    });
    expect(n.findings.map((x) => x.id)).toEqual(["F2"]);
    const out = go(n.findings);
    expect(out.findings.map((x) => [x.id, x.disposition])).toEqual([["F2", "blocking"]]);
    expect(out.verdict).toBe("FAIL");
  });

  test("two findings that cite one earlier finding are both settled by it", () => {
    const { id, ...rest } = again();
    const ctx = { card: "A-1", criteria: ["C1"], decided: [], round: 2 };
    const { id: _, ...small } = again({ severity: "minor" });
    const twice = [small, { ...rest, line: 30 }];
    const waivedBoth = normalizeAnswer(twice, { ...ctx, prior: [waivedPrior()] });
    const held = go(waivedBoth.findings);
    expect(held.findings.map((x) => [x.id, x.disposition])).toEqual([
      ["F1", "waived"],
      ["F2", "waived"],
    ]);
    const open = normalizeAnswer(twice, { ...ctx, prior: [prior()] });
    const out = run(open.findings, { prior: [prior()], round: 2 });
    expect(out.findings.map((x) => [x.id, x.prior_ref, x.disposition])).toEqual([
      ["F1", "F1", "blocking"],
      ["F2", "F1", "blocking"],
    ]);
    expect(out.verdict).toBe("FAIL");
    expect(kinds(out)).not.toContain("review.finding-parked");
  });

  test("evidence does not change a waived id", () => {
    expect(dispositions(go([again({ evidence: "a concrete case" })]))).toEqual(["waived"]);
  });

  test("a waived blocker with a decided major passes; with a blocking major it fails", () => {
    const decided = f({ id: "F2", severity: "major", decided_ref: "D1" });
    const major = f({ id: "F3", severity: "major", file: "src/y/b.ts", line: 3 });
    expect(go([again(), decided]).verdict).toBe("PASS");
    const out = go([again(), major]);
    expect(dispositions(out)).toEqual(["waived", "blocking"]);
    expect(out.verdict).toBe("FAIL");
  });
});
