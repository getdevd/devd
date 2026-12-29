import { z } from "zod";

/** The result of a role for one case: the majority of its trials. */
const Majority = z.enum(["pass", "fail"]);
type Majority = z.infer<typeof Majority>;

export const CaseMajority = z.strictObject({
  case: z.string(),
  baseline: Majority.nullable(),
  candidate: Majority.nullable(),
  /** True only when both roles have a majority and the two differ. */
  changed: z.boolean(),
});
export type CaseMajority = z.infer<typeof CaseMajority>;

/** A trial that failed or errored is not a pass; a majority needs more than half of the trials. */
function majorityOf(passes: readonly boolean[]): Majority | null {
  if (passes.length === 0) return null;
  return passes.filter(Boolean).length * 2 > passes.length ? "pass" : "fail";
}

/** The majority of each role for each case, in case order of first appearance. */
export function judgeCases(
  trials: readonly {
    variant: "baseline" | "candidate";
    result: { case: string; outcome: string };
  }[],
  /** The planned trials of a role for a case: a role with fewer results has no majority yet. */
  required: number,
): CaseMajority[] {
  const names = [...new Set(trials.map((t) => t.result.case))];
  return names.map((name) => {
    const of = (variant: "baseline" | "candidate") => {
      const rows = trials.filter((t) => t.variant === variant && t.result.case === name);
      return rows.length < required
        ? null
        : majorityOf(rows.map((t) => t.result.outcome === "passed"));
    };
    const baseline = of("baseline");
    const candidate = of("candidate");
    return {
      case: name,
      baseline,
      candidate,
      changed: baseline !== null && candidate !== null && baseline !== candidate,
    };
  });
}

/** Cases passed by majority: the candidate minus the baseline, over cases with both majorities. */
export const majorityDelta = (cases: readonly CaseMajority[]): number => {
  const both = cases.filter((c) => c.baseline !== null && c.candidate !== null);
  return (
    both.filter((c) => c.candidate === "pass").length -
    both.filter((c) => c.baseline === "pass").length
  );
};
