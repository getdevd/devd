/**
 * Scores replay runs and applies the fixed rule that accepts or rejects a candidate
 * setting. Pure: it reads run results, nothing else.
 */

export type ProofClass = "unit" | "local-stack" | "staging" | "e2e" | "post-deploy";

export interface ReplayCriterion {
  readonly id: string;
  readonly proof: ProofClass;
}

/** One replay run: the verify result, a result per runnable criterion, and its tokens. */
export interface ReplayRun {
  readonly verify: boolean;
  /** A criterion with no key was not reported by the run. */
  readonly criteria: Readonly<Record<string, boolean>>;
  readonly tokens: number;
}

export interface ReplayPair {
  readonly control: ReplayRun;
  readonly candidate: ReplayRun;
}

export type Verdict =
  | { readonly outcome: "accepted" }
  | { readonly outcome: "inconclusive"; readonly rule: "floor" }
  | {
      readonly outcome: "rejected";
      readonly rule: "present" | "full-passes" | "regression" | "cost";
    };

export interface ReplayReport {
  readonly verdict: Verdict;
  /** One line per criterion: "not replayable" or "scored". */
  readonly criteria: readonly {
    readonly id: string;
    readonly status: "scored" | "not replayable";
  }[];
  /** Token reduction per pair, as a percentage. */
  readonly reductions: readonly number[];
}

export const PAIRS = 3;
const FLOOR_PAIRS = 2;
/** The least token reduction, in percent, that counts. */
const MIN_REDUCTION = 15;

const RUNNABLE: readonly ProofClass[] = ["unit", "local-stack"];

export function runnableIds(criteria: readonly ReplayCriterion[]): string[] {
  return criteria.filter((c) => RUNNABLE.includes(c.proof)).map((c) => c.id);
}

function fullyPassing(run: ReplayRun, ids: readonly string[]): boolean {
  return run.verify && ids.every((id) => run.criteria[id] === true);
}

function missing(run: ReplayRun, ids: readonly string[]): boolean {
  return ids.some((id) => typeof run.criteria[id] !== "boolean");
}

/** `reduction >= 15%` by integers, so 15% exactly is not lost to rounding. */
function qualifies(pair: ReplayPair): boolean {
  const { tokens: c } = pair.control;
  return c > 0 && (c - pair.candidate.tokens) * 100 >= MIN_REDUCTION * c;
}

function reduction(pair: ReplayPair): number {
  const { tokens: c } = pair.control;
  return c > 0 ? ((c - pair.candidate.tokens) / c) * 100 : 0;
}

export function decide(
  criteria: readonly ReplayCriterion[],
  pairs: readonly ReplayPair[],
): ReplayReport {
  if (pairs.length !== PAIRS) throw new Error(`a replay needs ${PAIRS} pairs, got ${pairs.length}`);
  const ids = runnableIds(criteria);
  const reductions = pairs.map(reduction);
  const lines = criteria.map((c): ReplayReport["criteria"][number] => ({
    id: c.id,
    status: RUNNABLE.includes(c.proof) ? "scored" : "not replayable",
  }));
  const report = (verdict: Verdict): ReplayReport => ({ verdict, criteria: lines, reductions });

  const controlFull = pairs.filter((p) => fullyPassing(p.control, ids)).length;
  if (controlFull < FLOOR_PAIRS) return report({ outcome: "inconclusive", rule: "floor" });

  if (pairs.some((p) => missing(p.control, ids) || missing(p.candidate, ids))) {
    return report({ outcome: "rejected", rule: "present" });
  }
  const candidateFull = pairs.filter((p) => fullyPassing(p.candidate, ids)).length;
  if (candidateFull < controlFull) return report({ outcome: "rejected", rule: "full-passes" });

  const regressed = pairs.some((p) =>
    ids.some((id) => p.control.criteria[id] === true && p.candidate.criteria[id] !== true),
  );
  if (regressed) return report({ outcome: "rejected", rule: "regression" });

  // The pairs are odd in number, so the median is the middle pair by reduction.
  const middle = [...pairs].sort((a, b) => reduction(a) - reduction(b))[Math.floor(PAIRS / 2)];
  const cheap = pairs.filter(qualifies).length;
  if (!middle || !qualifies(middle) || cheap < FLOOR_PAIRS)
    return report({ outcome: "rejected", rule: "cost" });
  return report({ outcome: "accepted" });
}

/** Mature cards counted, and how many of them had a defect. */
export interface Cohort {
  readonly mature: number;
  readonly defective: number;
}

export type PostAdoption = "unknown" | "keep" | "revert";

/** Cards that must be mature under the change before the check gives a result. */
export const MIN_TREATED = 10;

export function postAdoption(treated: Cohort, before: Cohort): PostAdoption {
  if (treated.mature < MIN_TREATED || before.mature <= 0) return "unknown";
  // treated rate > before rate, compared by cross-multiplying.
  return treated.defective * before.mature > before.defective * treated.mature ? "revert" : "keep";
}
