import { type MetricTest, nonInferiority } from "./replay.ts";
import type { RecordFinding, ReviewCase, ReviewRecord } from "./review.ts";

/** A place a finding cites. */
type Place = { readonly file: string; readonly line: number };

/** Two places are the same when the file is the same and the lines are at most this far apart. */
const NEAR_LINES = 10;

/** Every place a finding cites: its own, then those in its `also`. */
const placesOf = (f: Place & { readonly also?: readonly Place[] }): Place[] => [
  { file: f.file, line: f.line },
  ...(f.also ?? []),
];

/**
 * The smallest line distance between a place of `a` and a place of `b` on the same file, or
 * null when no pair is near. Recall and finding overlap both match places with it.
 */
function distance(
  a: Place & { readonly also?: readonly Place[] },
  b: Place & { readonly also?: readonly Place[] },
): number | null {
  let best: number | null = null;
  for (const p of placesOf(a))
    for (const q of placesOf(b)) {
      const d = Math.abs(p.line - q.line);
      if (p.file === q.file && d <= NEAR_LINES && (best === null || d < best)) best = d;
    }
  return best;
}

/** A finding that blocks: a `blocker` or `major` one whose disposition is `blocking`. */
export const blocking = (f: RecordFinding): boolean =>
  (f.severity === "blocker" || f.severity === "major") && f.disposition === "blocking";

/** True when the finding's place, or a place in its `also`, is near `place`. */
export const atPlace = (f: RecordFinding, place: Place): boolean => distance(f, place) !== null;

const noVerdict = (r: ReviewRecord): boolean => r.outcome === "no-verdict";

const mean = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;

/** The share of trials with a blocking finding at `place`; a no-verdict trial is a miss. */
const hitShare = (trials: readonly ReviewRecord[], place: Place): number =>
  trials.filter((t) => !noVerdict(t) && t.findings.some((f) => blocking(f) && atPlace(f, place)))
    .length / trials.length;

/**
 * Recall of a planted case: the share of its trials with a blocking finding at the defect, less
 * the share of its clean twin's trials with one at the same place, floored at 0.
 */
export function recall(
  planted: readonly ReviewRecord[],
  twin: readonly ReviewRecord[],
  place: Place,
): number {
  return Math.max(0, hitShare(planted, place) - hitShare(twin, place));
}

/** The share of trials whose outcome is not PASS. */
export const falseFail = (trials: readonly ReviewRecord[]): number =>
  trials.filter((t) => t.outcome !== "PASS").length / trials.length;

/** The mean count per trial of new blocking findings; a no-verdict trial counts 1. */
export const newBlocking = (trials: readonly ReviewRecord[]): number =>
  mean(
    trials.map((t) =>
      noVerdict(t) ? 1 : t.findings.filter((f) => blocking(f) && f.prior_ref === null).length,
    ),
  );

/** The share of trials whose outcome is the most common of PASS and FAIL. */
export function agreement(trials: readonly ReviewRecord[]): number {
  const pass = trials.filter((t) => t.outcome === "PASS").length;
  const fail = trials.filter((t) => t.outcome === "FAIL").length;
  return Math.max(pass, fail) / trials.length;
}

/** Blocking findings matched one to one, near each other, the smallest distance first. */
function matched(a: readonly RecordFinding[], b: readonly RecordFinding[]): number {
  const pairs: { i: number; j: number; d: number }[] = [];
  a.forEach((x, i) => {
    b.forEach((y, j) => {
      const d = distance(x, y);
      if (d !== null) pairs.push({ i, j, d });
    });
  });
  pairs.sort((p, q) => p.d - q.d || p.i - q.i || p.j - q.j);
  const usedA = new Set<number>();
  const usedB = new Set<number>();
  for (const p of pairs) {
    if (usedA.has(p.i) || usedB.has(p.j)) continue;
    usedA.add(p.i);
    usedB.add(p.j);
  }
  return usedA.size;
}

/** The overlap of two trials' blocking findings; 0 when either has no verdict, 1 when both have none. */
function pairOverlap(x: ReviewRecord, y: ReviewRecord): number {
  if (noVerdict(x) || noVerdict(y)) return 0;
  const a = x.findings.filter(blocking);
  const b = y.findings.filter(blocking);
  if (a.length === 0 && b.length === 0) return 1;
  const m = matched(a, b);
  return m / (a.length + b.length - m);
}

/** The mean overlap over every pair of trials. */
export function overlap(trials: readonly ReviewRecord[]): number {
  const scores: number[] = [];
  for (let i = 0; i < trials.length; i++)
    for (let j = i + 1; j < trials.length; j++) {
      const [x, y] = [trials[i], trials[j]];
      if (x !== undefined && y !== undefined) scores.push(pairOverlap(x, y));
    }
  return scores.length === 0 ? 1 : mean(scores);
}

/** The share of trials with no verdict. */
export const noVerdictShare = (trials: readonly ReviewRecord[]): number =>
  trials.filter(noVerdict).length / trials.length;

type SetName = ReviewCase["kind"];
const SETS: readonly SetName[] = ["planted", "clean", "fix-round"];

type MetricName = "recall" | "false_fail" | "new_blocking" | "agreement" | "overlap" | "no_verdict";

/** Whether a rise of the metric is worse (`rise`) or a fall is (`fall`). */
const WORSE: Readonly<Record<MetricName, "rise" | "fall">> = {
  recall: "fall",
  false_fail: "rise",
  new_blocking: "rise",
  agreement: "fall",
  overlap: "fall",
  no_verdict: "rise",
};

const LABEL: Readonly<Record<MetricName, string>> = {
  recall: "recall fall",
  false_fail: "false-FAIL rise",
  new_blocking: "new blocking findings rise",
  agreement: "verdict agreement fall",
  overlap: "finding overlap fall",
  no_verdict: "no-verdict share rise",
};

const METRICS: readonly MetricName[] = [
  "recall",
  "false_fail",
  "new_blocking",
  "agreement",
  "overlap",
  "no_verdict",
];

type TestSpec = {
  readonly metric: MetricName;
  readonly set: SetName;
  readonly margin: number;
  /** False for a test that is computed and reported but never fails the gate. */
  readonly gated: boolean;
};

/**
 * The tests every set has: verdict agreement, finding overlap and no-verdict share. Overlap on
 * the clean set is report-only: clean cases have few findings, so it is too noisy at this size
 * for its margin (an owner decision after the first real run).
 */
const everySet = (set: SetName): TestSpec[] => [
  { metric: "agreement", set, margin: 0.3, gated: true },
  { metric: "overlap", set, margin: 0.3, gated: set !== "clean" },
  { metric: "no_verdict", set, margin: 0.25, gated: true },
];

/**
 * The 11 gated tests and the report-only one: each metric, the set it is tested in, and its
 * margin. The sets are small (about 6 to 8 cases of 3 trials), so the margins are wide: the
 * gate catches only a regression larger than its margin. A margin is never raised to make a
 * run pass.
 */
const TESTS: readonly TestSpec[] = [
  { metric: "recall", set: "planted", margin: 0.5, gated: true },
  { metric: "false_fail", set: "clean", margin: 0.4, gated: true },
  { metric: "new_blocking", set: "fix-round", margin: 0.6, gated: true },
  ...SETS.flatMap(everySet),
];

/** The fewest cases a set needs: below this, se is too poor an estimate. */
const MIN_SET_CASES = 6;

/** The gated metrics of one case in one arm. */
type CaseMetrics = Partial<Record<MetricName, number>>;

/** The trials of each case of an arm, in trial order. */
function byCase(records: readonly ReviewRecord[]): Map<string, ReviewRecord[]> {
  const out = new Map<string, ReviewRecord[]>();
  for (const r of records) out.set(r.case, [...(out.get(r.case) ?? []), r]);
  for (const trials of out.values()) trials.sort((a, b) => a.trial - b.trial);
  return out;
}

/** The metrics of each case of the set that the arm ran. */
function armMetrics(
  records: readonly ReviewRecord[],
  cases: readonly ReviewCase[],
): Map<string, CaseMetrics> {
  const trials = byCase(records.filter((r) => r.outcome !== "error"));
  const out = new Map<string, CaseMetrics>();
  for (const c of cases) {
    const t = trials.get(c.name);
    if (t === undefined || t.length === 0) continue;
    const m: CaseMetrics = {
      agreement: agreement(t),
      overlap: overlap(t),
      no_verdict: noVerdictShare(t),
    };
    if (c.kind === "clean") m.false_fail = falseFail(t);
    if (c.kind === "fix-round") m.new_blocking = newBlocking(t);
    if (c.defect !== undefined) {
      const twin = trials.get(c.defect.twin) ?? [];
      m.recall = recall(t, twin, c.defect);
    }
    out.set(c.name, m);
  }
  return out;
}

/** The difference of one metric for one case, positive when the new arm is worse. */
const worseBy = (metric: MetricName, oldValue: number, newValue: number): number =>
  WORSE[metric] === "rise" ? newValue - oldValue : oldValue - newValue;

/** The mean of the reported-only numbers over an arm's trials that have them. */
function reported(records: readonly ReviewRecord[]) {
  const of = (pick: (r: ReviewRecord) => number | null): number | null => {
    const xs = records.map(pick).filter((x): x is number => x !== null);
    return xs.length === 0 ? null : mean(xs);
  };
  return {
    duration_ms: of((r) => r.duration_ms),
    input_tokens: of((r) => r.input_tokens),
    cache_read_tokens: of((r) => r.cache_read_tokens),
    output_tokens: of((r) => r.output_tokens),
  };
}

/** Each set's mean of each metric over the cases the arm ran. */
function setMeans(metrics: Map<string, CaseMetrics>, cases: readonly ReviewCase[]) {
  const out: Record<string, Partial<Record<MetricName, number>>> = {};
  for (const set of SETS) {
    const rows = cases.filter((c) => c.kind === set).map((c) => metrics.get(c.name));
    const means: Partial<Record<MetricName, number>> = {};
    for (const metric of METRICS) {
      const xs = rows.map((m) => m?.[metric]).filter((x): x is number => x !== undefined);
      if (xs.length > 0) means[metric] = mean(xs);
    }
    out[set] = means;
  }
  return out;
}

type RunField = "arm" | "model" | "tool" | "devd_version";
const RUN_FIELDS: readonly RunField[] = ["arm", "model", "tool", "devd_version"];

/** A line for each case of the set whose trials are not exactly 1 to `trials`, each once. */
function trialProblems(
  name: string,
  runs: Map<string, ReviewRecord[]>,
  cases: readonly ReviewCase[],
  trials: number,
): string[] {
  const lines: string[] = [];
  const want = Array.from({ length: trials }, (_, i) => i + 1);
  for (const c of cases) {
    const got = (runs.get(c.name) ?? []).map((r) => r.trial);
    const missing = want.filter((t) => !got.includes(t));
    const twice = [...new Set(got.filter((t, i) => got.indexOf(t) !== i))];
    const extra = [...new Set(got.filter((t) => t > trials))];
    if (missing.length > 0)
      lines.push(`the ${name} arm lacks trial ${missing.join(", ")} of ${c.name}`);
    if (twice.length > 0)
      lines.push(`the ${name} arm has trial ${twice.join(", ")} of ${c.name} more than once`);
    if (extra.length > 0)
      lines.push(`the ${name} arm has trial ${extra.join(", ")} of ${c.name}, beyond ${trials}`);
  }
  return lines;
}

/** Why the records of one arm cannot be compared, one line each. */
function armProblems(
  name: string,
  records: readonly ReviewRecord[],
  cases: readonly ReviewCase[],
  set: string,
  trials: number,
): string[] {
  const lines: string[] = [];
  const other = records.find((r) => r.set !== set);
  if (other !== undefined)
    lines.push(`the ${name} arm has a record of another set (${other.set.slice(0, 12)})`);
  for (const field of RUN_FIELDS) {
    const values = [...new Set(records.map((r) => r[field]))];
    if (values.length > 1)
      lines.push(`the ${name} arm has ${values.length} values of ${field}: ${values.join(", ")}`);
  }
  for (const r of records.filter((x) => x.outcome === "error"))
    lines.push(`the ${name} arm has an error record: ${r.case} trial ${r.trial}: ${r.error ?? ""}`);
  const runs = byCase(records);
  const known = new Set(cases.map((c) => c.name));
  for (const c of runs.keys())
    if (!known.has(c)) lines.push(`the ${name} arm ran ${c}, which is not in the set`);
  return [...lines, ...trialProblems(name, runs, cases, trials)];
}

/** Why the case set cannot be gated, one line each. */
function setProblems(cases: readonly ReviewCase[]): string[] {
  const lines: string[] = [];
  const names = new Map(cases.map((c) => [c.name, c]));
  for (const c of cases) {
    if (c.defect === undefined) continue;
    if (names.get(c.defect.twin)?.kind !== "clean")
      lines.push(`the planted case ${c.name} has no clean twin ${c.defect.twin} in the set`);
  }
  for (const set of SETS) {
    const of = cases.filter((c) => c.kind === set);
    if (of.length < MIN_SET_CASES)
      lines.push(`the ${set} set has ${of.length} cases, fewer than ${MIN_SET_CASES}`);
    const seen = new Map<string, string>();
    for (const c of of) {
      const first = seen.get(c.card.id);
      if (first !== undefined)
        lines.push(`the ${set} cases ${first} and ${c.name} share the card ${c.card.id}`);
      else seen.set(c.card.id, c.name);
    }
  }
  return lines;
}

type GateTest = MetricTest & { readonly metric: MetricName; readonly set: SetName };

/** A case where the new arm is worse than the old arm by more than this is listed. */
const WORSE_CASE = 0.4;

type WorseCase = {
  readonly case: string;
  readonly metric: MetricName;
  readonly old: number;
  readonly new: number;
};

/** Each test over the cases both arms have metrics for, and the cases much worse in the new arm. */
function pairedTests(
  o: Map<string, CaseMetrics>,
  n: Map<string, CaseMetrics>,
  cases: readonly ReviewCase[],
): { tests: GateTest[]; reportOnly: GateTest[]; worse: WorseCase[] } {
  const tests: GateTest[] = [];
  const reportOnly: GateTest[] = [];
  const worse: WorseCase[] = [];
  for (const t of TESTS) {
    const diffs: number[] = [];
    for (const c of cases.filter((x) => x.kind === t.set)) {
      const a = o.get(c.name)?.[t.metric];
      const b = n.get(c.name)?.[t.metric];
      if (a === undefined || b === undefined) continue;
      const d = worseBy(t.metric, a, b);
      diffs.push(d);
      if (d > WORSE_CASE) worse.push({ case: c.name, metric: t.metric, old: a, new: b });
    }
    (t.gated ? tests : reportOnly).push({
      metric: t.metric,
      set: t.set,
      ...nonInferiority(diffs, t.margin),
    });
  }
  return { tests, reportOnly, worse };
}

type ReviewGateReport = {
  readonly gate: true;
  readonly passed: boolean;
  readonly reasons: readonly string[];
  readonly set: string;
  readonly trials: number;
  readonly tests: readonly GateTest[];
  /** Tests computed like the others and printed, that never fail the gate. */
  readonly report_only: readonly GateTest[];
  readonly means: {
    readonly old: ReturnType<typeof setMeans>;
    readonly new: ReturnType<typeof setMeans>;
  };
  readonly reported: {
    readonly old: ReturnType<typeof reported>;
    readonly new: ReturnType<typeof reported>;
  };
  readonly worse: readonly WorseCase[];
};

/**
 * The review gate. It fails when the arms cannot be compared (another set, mixed settings, a
 * missing, repeated or extra trial, a case outside the set, an error record) or the set cannot
 * be gated (a planted case without its twin, a set under 6 cases, two cases of one card in a
 * set). Else each of the 11 gated tests is a paired non-inferiority test with the case of its set as
 * the unit: d is the mean per-case difference (positive is worse), and the test fails when
 * u = d + 1.645 * se is above its margin. The report-only test (overlap on the clean set) is
 * computed the same way and listed apart; it never fails the gate.
 */
export function reviewGate(
  oldArm: readonly ReviewRecord[],
  newArm: readonly ReviewRecord[],
  set: { readonly cases: readonly ReviewCase[]; readonly set: string; readonly trials: number },
): ReviewGateReport {
  const reasons = [
    ...armProblems("old", oldArm, set.cases, set.set, set.trials),
    ...armProblems("new", newArm, set.cases, set.set, set.trials),
    ...setProblems(set.cases),
  ];
  const o = armMetrics(oldArm, set.cases);
  const n = armMetrics(newArm, set.cases);
  const { tests, reportOnly, worse } = pairedTests(o, n, set.cases);
  if (reasons.length === 0)
    for (const t of tests) {
      const what = `the ${LABEL[t.metric]} (${t.set})`;
      if (t.u === null) reasons.push(`${what} cannot be computed`);
      else if (t.u > t.margin)
        reasons.push(`${what} upper bound ${t.u.toFixed(4)} is above ${t.margin}`);
    }
  return {
    gate: true,
    passed: reasons.length === 0,
    reasons,
    set: set.set,
    trials: set.trials,
    tests,
    report_only: reportOnly,
    means: { old: setMeans(o, set.cases), new: setMeans(n, set.cases) },
    reported: { old: reported(oldArm), new: reported(newArm) },
    worse,
  };
}
