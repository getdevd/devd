/** The review eval metrics and gate, on synthetic records. */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { nonInferiority, replayGate } from "../../../src/eval/replay.ts";
import type { Defect, RecordFinding, ReviewCase, ReviewRecord } from "../../../src/eval/review.ts";
import {
  agreement,
  falseFail,
  newBlocking,
  noVerdictShare,
  overlap,
  recall,
  reviewGate,
} from "../../../src/eval/review-gate.ts";
import type { CaseRecord } from "../../../src/eval/role.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";

const finding = (over: Partial<RecordFinding> = {}): RecordFinding => ({
  id: "F1",
  severity: "major",
  file: "src/a.ts",
  line: 20,
  also: [],
  disposition: "blocking",
  prior_ref: null,
  problem: "wrong",
  arbiter: null,
  ...over,
});

const record = (over: Partial<ReviewRecord> = {}): ReviewRecord => ({
  set: "set-1",
  case: "c",
  kind: "clean",
  trial: 1,
  arm: "old",
  model: "m",
  tool: "claude",
  devd_version: "v1",
  outcome: "PASS",
  findings: [],
  duration_ms: 10,
  input_tokens: 100,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  output_tokens: 5,
  prompt_chars: 1000,
  ...over,
});

const fail = (findings: RecordFinding[]) => record({ outcome: "FAIL", findings });
const nv = () => record({ outcome: "no-verdict" });
const PLACE = { file: "src/a.ts", line: 25 };

describe("recall", () => {
  test("hits at the defect less the twin's hits at the same place", () => {
    const planted = [
      fail([finding()]),
      fail([finding()]),
      fail([finding()]),
      fail([finding()]),
      record(),
    ];
    const twin = [fail([finding({ line: 30 })]), record(), record(), record(), record()];
    expect(recall(planted, twin, PLACE)).toBeCloseTo(0.6, 9);
  });

  test("is floored at 0 when the twin has more hits", () => {
    expect(
      recall([record(), fail([finding()])], [fail([finding()]), fail([finding()])], PLACE),
    ).toBe(0);
  });

  test("a finding on the same line of another file is not at the defect", () => {
    const other = [fail([finding({ file: "src/b.ts", line: 25 })])];
    expect(recall(other, [record()], PLACE)).toBe(0);
  });

  test("a place in `also` counts; one more than 10 lines away does not", () => {
    const viaAlso = fail([finding({ file: "x.ts", also: [{ file: "src/a.ts", line: 35 }] })]);
    const far = fail([finding({ line: 36 })]);
    expect(recall([viaAlso, far], [record()], PLACE)).toBe(0.5);
  });

  test("a finding whose primary place is elsewhere and whose `also` is at the defect is a hit", () => {
    const swapped = fail([
      finding({ file: "src/b.ts", line: 3, also: [{ file: "src/a.ts", line: 22 }] }),
    ]);
    expect(recall([swapped], [record()], PLACE)).toBe(1);
  });

  test("a minor, a parked finding and a no-verdict trial are misses", () => {
    const trials = [
      fail([finding({ severity: "minor" })]),
      fail([finding({ disposition: "parked" })]),
      record({ outcome: "no-verdict", findings: [finding()] }),
      fail([finding({ severity: "blocker" })]),
    ];
    expect(recall(trials, [record()], PLACE)).toBe(0.25);
  });
});

describe("the other metrics", () => {
  test("false-FAIL: each outcome that is not PASS", () => {
    expect(falseFail([record(), fail([]), nv(), record()])).toBe(0.5);
  });

  test("new blocking findings: blocking with no prior_ref, and 1 per no-verdict trial", () => {
    const t = fail([
      finding(),
      finding({ id: "F2" }),
      finding({ id: "F3", prior_ref: "F0" }),
      finding({ id: "F4", severity: "minor" }),
    ]);
    expect(newBlocking([t, nv(), record()])).toBe(1);
  });

  test("verdict agreement: the share of the most common of PASS and FAIL", () => {
    expect(agreement([record(), record(), fail([]), nv(), record()])).toBe(0.6);
  });

  test("finding overlap: one-to-one near matches; two empty trials 1; a no-verdict 0", () => {
    expect(overlap([record(), record()])).toBe(1);
    expect(overlap([record(), nv()])).toBe(0);
    const two = fail([finding({ line: 10 }), finding({ line: 50 })]);
    expect(overlap([two, fail([finding({ line: 15 })])])).toBe(0.5);
    expect(
      overlap([
        fail([finding({ line: 10 })]),
        fail([finding({ line: 12 }), finding({ line: 14 })]),
      ]),
    ).toBe(0.5);
    expect(overlap([fail([finding()]), fail([finding({ file: "src/b.ts" })])])).toBe(0);
  });

  test("finding overlap: two findings that cite the same places with primary and `also` swapped match", () => {
    const x = finding({ file: "src/a.ts", line: 20, also: [{ file: "src/b.ts", line: 80 }] });
    const y = finding({ file: "src/b.ts", line: 82, also: [{ file: "src/a.ts", line: 21 }] });
    expect(overlap([fail([x]), fail([y])])).toBe(1);
    const elsewhere = finding({
      file: "src/c.ts",
      line: 20,
      also: [{ file: "src/d.ts", line: 80 }],
    });
    expect(overlap([fail([x]), fail([elsewhere])])).toBe(0);
  });

  test("finding overlap pairs by the smallest distance over all cited places", () => {
    // x is 1 line from z through its `also`, and 5 lines from y by its primary place.
    const x = finding({ line: 20, also: [{ file: "src/b.ts", line: 50 }] });
    const y = finding({ line: 25 });
    const z = finding({ file: "src/b.ts", line: 51, also: [{ file: "src/a.ts", line: 29 }] });
    // One-to-one: x takes z (distance 1); y then matches nothing in the second trial.
    expect(overlap([fail([x, y]), fail([z])])).toBe(0.5);
    // With z alone near y only through its `also` (4 lines), y and z still match.
    expect(overlap([fail([y]), fail([z])])).toBe(1);
  });

  test("no-verdict share", () => {
    expect(noVerdictShare([nv(), record(), record(), record()])).toBe(0.25);
  });
});

const HISTORY = {
  review_verdicts: [],
  finding_replies: [],
  review_budget: null,
  verifications: [],
};
const OID = "a".repeat(40);

const defectOf = (name: string): Defect => ({
  file: "src/a.ts",
  line: 25,
  operator: "flip",
  before: "a === b",
  after: "a !== b",
  twin: `clean-${name.slice(-1)}`,
});

const mkCase = (name: string, kind: ReviewCase["kind"], card = name): ReviewCase => ({
  name,
  kind,
  repo: "/repos/demo",
  base_commit: OID,
  head_tree: OID,
  round_at: 1,
  card: { id: card, title: "t", description: "d" },
  restore: HISTORY,
  ...(kind === "planted" ? { defect: defectOf(name) } : {}),
});

const PASSED: Partial<ReviewRecord> = { outcome: "PASS" };
const FAILED: Partial<ReviewRecord> = { outcome: "FAIL" };

const N = 10;
const CASES: ReviewCase[] = Array.from({ length: N }, (_, i) => [
  mkCase(`clean-${i}`, "clean"),
  mkCase(`planted-${i}`, "planted", `p${i}`),
  mkCase(`fix-${i}`, "fix-round"),
]).flat();
const TRIALS = 3;
const SET = { cases: CASES, set: "set-1", trials: TRIALS };

/** Every trial of every case; `pick` gives the trial's record fields. */
const armOf = (
  arm: "old" | "new",
  pick: (c: ReviewCase, trial: number) => Partial<ReviewRecord> = () => ({}),
): ReviewRecord[] =>
  CASES.flatMap((c) =>
    Array.from({ length: TRIALS }, (_, t) =>
      record({ case: c.name, kind: c.kind, trial: t + 1, arm, ...pick(c, t + 1) }),
    ),
  );

/** The planted cases are caught in every trial; the clean ones pass. */
const catching = (c: ReviewCase): Partial<ReviewRecord> =>
  c.kind === "planted" ? { outcome: "FAIL", findings: [finding()] } : {};

describe("the review gate", () => {
  test("two equal arms pass with 11 gated tests and 1 report-only test, each d, se and u 0", () => {
    const gate = reviewGate(armOf("old", catching), armOf("new", catching), SET);
    expect(gate.reasons).toEqual([]);
    expect(gate.passed).toBe(true);
    expect(gate.tests).toHaveLength(11);
    expect(gate.report_only.map((t) => [t.metric, t.set])).toEqual([["overlap", "clean"]]);
    expect(gate.tests.some((t) => t.metric === "overlap" && t.set === "clean")).toBe(false);
    for (const t of [...gate.tests, ...gate.report_only])
      expect([t.d, t.se, t.u]).toEqual([0, 0, 0]);
    expect(gate.means.old.planted?.recall).toBe(1);
  });

  test("a recall fall fails on recall; a recall rise passes", () => {
    const missing = (c: ReviewCase) => (c.kind === "planted" ? PASSED : {});
    const fell = reviewGate(armOf("old", catching), armOf("new", missing), SET);
    expect(fell.passed).toBe(false);
    expect(fell.reasons).toEqual(["the recall fall (planted) upper bound 1.0000 is above 0.5"]);
    const recallTest = fell.tests.find((t) => t.metric === "recall");
    expect(recallTest?.d).toBe(1);
    expect(fell.worse).toHaveLength(N);
    const rose = reviewGate(armOf("old", missing), armOf("new", catching), SET);
    expect(rose.reasons).toEqual([]);
    expect(rose.tests.find((t) => t.metric === "recall")?.d).toBe(-1);
  });

  test("a recall fall of 2/3 fails; a fall of exactly the margin passes, as u must be above it", () => {
    const hits =
      (n: number) =>
      (c: ReviewCase, t: number): Partial<ReviewRecord> =>
        c.kind === "planted" && t <= n ? { ...FAILED, findings: [finding()] } : {};
    const fell = reviewGate(armOf("old", hits(3)), armOf("new", hits(1)), SET);
    expect(fell.reasons).toContain("the recall fall (planted) upper bound 0.6667 is above 0.5");
    const two = { ...SET, trials: 2 };
    const ofTwo = (arm: "old" | "new", n: number) =>
      armOf(arm, hits(n)).filter((r) => r.trial <= 2);
    const edge = reviewGate(ofTwo("old", 2), ofTwo("new", 1), two);
    const recallTest = edge.tests.find((t) => t.metric === "recall");
    expect([recallTest?.d, recallTest?.se, recallTest?.u]).toEqual([0.5, 0, 0.5]);
    expect(edge.reasons.filter((r) => r.includes("recall"))).toEqual([]);
    const all = reviewGate(ofTwo("old", 2), ofTwo("new", 0), two);
    expect(all.reasons).toContain("the recall fall (planted) upper bound 1.0000 is above 0.5");
  });

  test("an overlap fall on the clean set is reported only; on the fix-round set it fails", () => {
    // Each trial blocks at another file on a prior finding: the outcome and every other metric
    // stay the same, and the overlap of every pair of trials falls from 1 to 0.
    const scattered =
      (kind: ReviewCase["kind"]) =>
      (c: ReviewCase, t: number): Partial<ReviewRecord> =>
        c.kind === kind
          ? { findings: [finding({ file: `src/f${t}.ts`, prior_ref: "P1" })] }
          : catching(c);
    const clean = reviewGate(armOf("old", catching), armOf("new", scattered("clean")), SET);
    expect(clean.reasons).toEqual([]);
    expect(clean.passed).toBe(true);
    const shown = clean.report_only.find((t) => t.metric === "overlap" && t.set === "clean");
    expect(shown?.d).toBe(1);
    expect(shown?.u).toBeGreaterThan(0.3);
    const fix = reviewGate(armOf("old", catching), armOf("new", scattered("fix-round")), SET);
    expect(fix.reasons).toEqual([
      "the finding overlap fall (fix-round) upper bound 1.0000 is above 0.3",
    ]);
  });

  test("a false-FAIL rise on the clean set fails on false-FAIL", () => {
    const failing = (c: ReviewCase, t: number) =>
      c.kind === "clean" && t <= 2 ? { ...FAILED, findings: [finding()] } : catching(c);
    const gate = reviewGate(armOf("old", catching), armOf("new", failing), SET);
    expect(gate.passed).toBe(false);
    expect(gate.reasons.some((r) => r.startsWith("the false-FAIL rise (clean) upper bound"))).toBe(
      true,
    );
  });

  test("the gate's d, se and u are nonInferiority's, as in the replay gate", () => {
    const failing = (c: ReviewCase, t: number) =>
      c.kind === "clean" && t <= Number(c.name.slice(-1)) % 3 ? FAILED : catching(c);
    const gate = reviewGate(armOf("old", catching), armOf("new", failing), SET);
    const diffs = CASES.filter((c) => c.kind === "clean").map(
      (c) => (Number(c.name.slice(-1)) % 3) / TRIALS,
    );
    expect(gate.tests.find((t) => t.metric === "false_fail")).toEqual({
      metric: "false_fail",
      set: "clean",
      ...nonInferiority(diffs, 0.4),
    });
    // The replay gate gives the same numbers for the same differences.
    const names = CASES.filter((c) => c.kind === "clean").map((c) => c.name);
    const replayArm = (asks: (i: number, t: number) => boolean): CaseRecord[] =>
      names.flatMap((n, i) =>
        Array.from({ length: TRIALS }, (_, t) => ({
          case: n,
          owner_asked: asks(i, t + 1),
          expected_hit: true,
          forbidden_hit: false,
          tokens_in: 100,
          tokens_out: 1,
        })),
      );
    const replay = replayGate(
      replayArm(() => false),
      replayArm((i, t) => t <= i % 3),
      { cases: names, trials: TRIALS },
    );
    const own = nonInferiority(diffs, replay.non_inferiority.owner_ask_rate.margin);
    expect(replay.non_inferiority.owner_ask_rate.d).toBeCloseTo(own.d ?? Number.NaN, 12);
    expect(replay.non_inferiority.owner_ask_rate.se).toBeCloseTo(own.se ?? Number.NaN, 12);
    expect(replay.non_inferiority.owner_ask_rate.u).toBeCloseTo(own.u ?? Number.NaN, 12);
  });

  test("replay.ts holds the only implementation of the bound", () => {
    const files = readdirSync(join(REPO_ROOT, "src"), { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".ts"))
      .filter((f) =>
        /=\s*1\.645\b|function nonInferiority\b/.test(
          readFileSync(join(REPO_ROOT, "src", f), "utf8"),
        ),
      );
    expect(files).toEqual([join("eval", "replay.ts")]);
    const gate = readFileSync(join(REPO_ROOT, "src", "eval", "review-gate.ts"), "utf8");
    expect(gate).toContain('import { type MetricTest, nonInferiority } from "./replay.ts";');
    expect(gate).not.toContain("Math.sqrt");
  });

  test("records that cannot be compared fail the gate and are named", () => {
    const old = armOf("old", catching);
    const fresh = armOf("new", catching);
    const bad: ReviewRecord[] = [
      ...fresh.filter((r) => !(r.case === "clean-0" && r.trial === 2)),
      record({ case: "clean-1", trial: 1, arm: "new" }),
      record({ case: "clean-2", trial: 4, arm: "new" }),
      record({ case: "ghost", trial: 1, arm: "new" }),
      record({ case: "fix-0", trial: 1, arm: "new", outcome: "error", error: "boom" }),
      record({ case: "fix-1", trial: 1, arm: "new", model: "other" }),
      record({ case: "fix-2", trial: 1, arm: "new", set: "set-2" }),
    ];
    const gate = reviewGate(old, bad, SET);
    expect(gate.passed).toBe(false);
    expect(gate.reasons).toEqual([
      "the new arm has a record of another set (set-2)",
      "the new arm has 2 values of model: m, other",
      "the new arm has an error record: fix-0 trial 1: boom",
      "the new arm ran ghost, which is not in the set",
      "the new arm lacks trial 2 of clean-0",
      "the new arm has trial 1 of fix-0 more than once",
      "the new arm has trial 1 of clean-1 more than once",
      "the new arm has trial 1 of fix-1 more than once",
      "the new arm has trial 4 of clean-2, beyond 3",
      "the new arm has trial 1 of fix-2 more than once",
    ]);
  });

  test("a set of 6 cases passes the checks; a planted case without its twin, a set of 5 and a shared card id fail", () => {
    const six = CASES.filter((c) => Number(c.name.slice(-1)) < 6);
    const armIn = (a: "old" | "new", cases: readonly ReviewCase[]) =>
      armOf(a, catching).filter((r) => cases.some((c) => c.name === r.case));
    const whole = reviewGate(armIn("old", six), armIn("new", six), { ...SET, cases: six });
    expect(whole.reasons).toEqual([]);
    const cases = [
      ...six.filter((c) => c.name !== "clean-0" && c.name !== "fix-5"),
      mkCase("fix-x", "fix-round", "fix-1"),
    ];
    const extra = (a: "old" | "new") =>
      Array.from({ length: TRIALS }, (_, t) =>
        record({ case: "fix-x", kind: "fix-round", trial: t + 1, arm: a }),
      );
    const gate = reviewGate(
      [...armIn("old", cases), ...extra("old")],
      [...armIn("new", cases), ...extra("new")],
      { ...SET, cases },
    );
    expect(gate.reasons).toEqual([
      "the planted case planted-0 has no clean twin clean-0 in the set",
      "the clean set has 5 cases, fewer than 6",
      "the fix-round cases fix-1 and fix-x share the card fix-1",
    ]);
  });
});
