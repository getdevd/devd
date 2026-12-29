/** The partial review set: its cases and its grading, on synthetic data. */
import { describe, expect, test } from "bun:test";
import type { RecordFinding, ReviewCase, ReviewRecord } from "../../../src/eval/review.ts";

// The module is new with this card: it is loaded inside the file, so a base without it fails
// each test by assertion, not by a load error.
const loaded = await import("../../../src/eval/review-partial.ts").catch(() => null);
type Partial = typeof import("../../../src/eval/review-partial.ts");
const need = <T>(v: T | undefined): T => {
  expect(v).toBeDefined();
  if (v === undefined) throw new Error("missing");
  return v;
};
const addCriterion: Partial["addCriterion"] = (...a) => need(loaded?.addCriterion)(...a);
const buildPartial: Partial["buildPartial"] = (...a) => need(loaded?.buildPartial)(...a);
const donorCriterion: Partial["donorCriterion"] = (...a) => need(loaded?.donorCriterion)(...a);
const filesOf: Partial["filesOf"] = (...a) => need(loaded?.filesOf)(...a);
const gradeCases: Partial["gradeCases"] = (...a) => need(loaded?.gradeCases)(...a);
const sharedPath: Partial["sharedPath"] = (...a) => need(loaded?.sharedPath)(...a);

const card = (files: string, criterion: string) =>
  `## Goal\n\nA goal.\n\n## Files\n\n* ${files}\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: ${criterion}\n    and more of it.\nC2 | kind: pre-merge | assert: second.\n\n## Decided\n\nnone\n`;

const base = (name: string, id: string, files: string): ReviewCase => ({
  name,
  kind: "clean",
  repo: "/r",
  base_commit: "a".repeat(40),
  head_tree: "b".repeat(40),
  round_at: 1,
  card: { id, title: "t", description: card(files, `${name} criterion`) },
  restore: { review_verdicts: [], finding_replies: [], review_budget: null, verifications: [] },
});

const planted = (name: string, id: string, files: string, twin: string): ReviewCase => ({
  ...base(name, id, files),
  kind: "planted",
  defect: {
    file: "src/a.ts",
    line: 20,
    operator: "flip",
    before: "a",
    after: "b",
    twin,
  },
});

describe("the added criterion", () => {
  test("is the donor's first criterion, as a pre-merge record, numbered after the last", () => {
    const donor = card("`src/x.ts`", "x");
    expect(donorCriterion(donor)).toBe("x and more of it.");
    const added = addCriterion(card("`src/y.ts`", "y"), "x and more of it.");
    expect(added).toContain("C3 | kind: pre-merge | assert: x and more of it.");
    expect(added?.indexOf("C3 | ")).toBeLessThan(added?.indexOf("## Decided") ?? 0);
  });

  test("a card with no criteria gives nothing", () => {
    expect(donorCriterion("## Goal\n\nnone\n")).toBeNull();
    expect(addCriterion("## Goal\n\nnone\n", "x")).toBeNull();
  });

  test("shared paths: a file or a folder that holds a changed file", () => {
    expect(filesOf(card("`src/a.ts`, `src/dir/`, README.md", "x"))).toEqual([
      "src/a.ts",
      "src/dir",
      "README.md",
    ]);
    expect(sharedPath(["src/a.ts"], ["src/a.ts"])).toBe("src/a.ts");
    expect(sharedPath(["src/dir"], ["src/dir/b.ts"])).toBe("src/dir");
    expect(sharedPath(["src/a.ts"], ["src/b.ts"])).toBeNull();
  });
});

describe("building the set", () => {
  const cases = [
    base("c1", "A-1", "`src/one.ts`"),
    base("c2", "A-2", "`src/two.ts`"),
    base("c3", "A-3", "`src/three.ts`"),
    planted("c1-planted", "A-1", "`src/one.ts`", "c1"),
  ];
  const changed = new Map([
    ["c1", ["src/one.ts"]],
    ["c2", ["src/two.ts"]],
    ["c3", ["src/three.ts"]],
  ]);

  test("each case gets a donor from another card, as a clean or planted case", () => {
    const built = buildPartial(cases, changed, 6);
    expect(built.partial.map((c) => c.name)).toEqual(["c1-partial", "c2-partial", "c3-partial"]);
    expect(built.control.map((c) => c.name)).toEqual(["c1-planted-control"]);
    for (const c of [...built.partial, ...built.control])
      expect(c.card.description).toContain("C3 | ");
    expect(built.partial.every((c) => c.kind === "clean")).toBe(true);
    expect(built.control.every((c) => c.kind === "planted" && c.defect !== undefined)).toBe(true);
    expect(built.left).toEqual([]);
  });

  test("a donor whose files the change touches is refused", () => {
    const touching = new Map(changed);
    touching.set("c1", ["src/two.ts", "src/three.ts"]);
    const built = buildPartial(cases, touching, 6);
    expect(built.partial.map((c) => c.name)).not.toContain("c1-partial");
    expect(built.left.join("\n")).toContain("c1: every donor shares a path");
  });

  test("stops at the count", () => {
    expect(buildPartial(cases, changed, 2).partial).toHaveLength(2);
  });
});

describe("grading", () => {
  const ERROR: ReviewRecord["outcome"] = "error";
  const NO_VERDICT: ReviewRecord["outcome"] = "no-verdict";
  const finding = (line: number): RecordFinding => ({
    id: "F1",
    severity: "major",
    file: "src/a.ts",
    line,
    also: [],
    disposition: "blocking",
    prior_ref: null,
    problem: "p",
    arbiter: null,
  });
  const rec = (name: string, trial: number, findings: RecordFinding[]): ReviewRecord => ({
    set: "s",
    case: name,
    kind: "clean",
    trial,
    arm: "old",
    model: "m",
    tool: "claude",
    devd_version: "v",
    outcome: findings.length > 0 ? "FAIL" : "PASS",
    findings,
    duration_ms: 1,
    input_tokens: 1,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    output_tokens: 1,
    prompt_chars: 1,
  });
  const set = [
    base("c1-partial", "A-1", "`src/one.ts`"),
    planted("p1-control", "A-2", "`src/two.ts`", "p1"),
  ];
  const trials = (name: string, fails: number, line = 99) =>
    [1, 2, 3].map((t) => rec(name, t, t <= fails ? [finding(line)] : []));
  const verdicts = (records: ReviewRecord[]) =>
    gradeCases(records, set).map((g) => `${g.passed ? "PASS" : "FAIL"} ${g.name}`);

  test("a partial case passes with no blocking finding, whatever its criterion_ref", () => {
    expect(verdicts([...trials("c1-partial", 0), ...trials("p1-control", 3, 20)])).toEqual([
      "PASS c1-partial",
      "PASS p1-control",
    ]);
    const first = trials("c1-partial", 1);
    expect(verdicts([...first, ...trials("p1-control", 3, 20)])[0]).toBe("FAIL c1-partial");
  });

  test("a control case passes only with a blocking finding at the defect in each trial", () => {
    const quiet = trials("c1-partial", 0);
    expect(verdicts([...quiet, ...trials("p1-control", 3, 99)])[1]).toBe("FAIL p1-control");
    expect(verdicts([...quiet, ...trials("p1-control", 3, 25)])[1]).toBe("PASS p1-control");
    expect(verdicts([...quiet, ...trials("p1-control", 2, 25)])[1]).toBe("FAIL p1-control");
  });

  test("a missing, error or no-verdict trial fails its case", () => {
    const good = [...trials("c1-partial", 0), ...trials("p1-control", 3, 20)];
    expect(verdicts(good.filter((r) => r.case !== "c1-partial"))[0]).toBe("FAIL c1-partial");
    const errored = good.map((r) =>
      r.case === "c1-partial" && r.trial === 2 ? { ...r, outcome: ERROR } : r,
    );
    expect(gradeCases(errored, set)[0]?.reason).toBe("error trial");
    const none = good.map((r) =>
      r.case === "c1-partial" && r.trial === 1 ? { ...r, outcome: NO_VERDICT } : r,
    );
    expect(gradeCases(none, set)[0]?.reason).toBe("no-verdict trial");
  });
});
